// The page end to end against the fake daemon: the Servers table, a server's week and its details.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { acme, groupView, library, routeOf, rule as routeRule, ruleView, server, slotView } from "./fake-daemon.mjs"
import {
  servePage, auroraWithDown, BASE, browser, card, cardWords, daemon, manyServers, nav, open, openFilter, readoutOf, requests, rowOf,
  rowsOf, shownWords, showOthers, tableOf, toast, toneOf, underPointer, until, weekButton, weekPlace,
} from "./page-harness.mjs"

servePage()

const AURORA = "all-aurora"

/** EU and Home on the group All Aurora, both on Amsterdam; Lab on the source Aurora, on Frankfurt; Office on Paris itself and Kids
 * on Direct. */
function owners() {
  const at = (id, name, exit, minute, server) => ({ ...slotView(id, 3, { name, exit }), createdAt: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString(), server, appliedServer: server, runtime: { ...slotView(id, 3, { name, exit }).runtime, applied: server ? { kind: "up", server } : { kind: "direct" } } })
  const group = { kind: "group", group: AURORA }
  const slots = [
    at("eu", "EU", group, 1, "l-ams"), at("home", "Home", group, 2, "l-ams"), at("lab", "Lab", { kind: "source", source: "aurora" }, 3, "l-fra"),
    at("office", "Office", { kind: "server", server: "l-par" }, 4, "l-par"), { ...at("kids", "Kids", { kind: "direct" }, 5, null), status: "direct" },
  ]
  daemon.set({ slots: new Map(slots.map((x) => [x.id, x])), groups: new Map([[AURORA, { ...daemon.groups()[0], usedBy: ["eu", "home"] }]]) })
}

/** The drawing's evening, Tuesday 17 November 2026 at 20:30 in Moscow, and a page opened then and there with its clock stopped. */
const EVENING = Date.parse("2026-11-17T20:30:00+03:00")

async function openAtEvening(path, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark", timezoneId: "Europe/Moscow", locale: "en-US" })
  await context.addInitScript(() => localStorage.setItem("theme", "dark"))
  await context.clock.setFixedTime(EVENING)
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  await page.goto(daemon.url + path)
  return { page, close: () => context.close() }
}

/** Runs `run` with this process in Moscow, as the page's zone is, and gives the process its own zone back after. */
async function inMoscow(run) {
  const zone = process.env.TZ
  process.env.TZ = "Europe/Moscow"
  try {
    return await run()
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
}

/** Waits for a server's details to draw their week's pings: the frame of a week still being read draws the same chart, but only the
 * read week's is a group that takes the keys. */
const weekDrawn = (dialog) => dialog.getByRole("group", { name: "The week by six hours" }).locator("svg.recharts-surface").waitFor()

/** How a chart's single-line readout in `scope`, a dialog, stands: the gap from Failovers' name to its value, the mark-to-label
 * gap in the p50/p95 legend at rest, the tops of every item on the one line, Failovers' right edge, how far anything reaches past
 * the content's right edge, the plot's top, the tone of each dash in it and whether any stands outside a value. */
const readoutBoxes = (scope) => scope.evaluate((el) => {
  const box = (n) => n.getBoundingClientRect()
  const readout = el.querySelector("[data-slot=chart-readout]")
  const legend = readout.querySelector("[data-slot=chart-legend]")
  const keys = [...readout.querySelectorAll("[data-slot=chart-key]")]
  const names = (k) => [...k.querySelectorAll("[data-slot=chart-name]")]
  const ping = readout.querySelector("[data-key=ping]")
  const failovers = readout.querySelector("[data-key=failovers]")
  const edge = box(el).right - parseFloat(getComputedStyle(el).paddingRight)
  const dashes = [...ping.querySelectorAll("*")].filter((n) => [...n.childNodes].some((c) => c.nodeType === 3 && c.textContent.includes("—")))
  const muted = getComputedStyle(failovers.querySelector("[data-slot=chart-name]")).color
  const tops = [...new Set([readout.querySelector("[data-slot=chart-window]"), ...readout.querySelectorAll("[data-slot=chart-name], [data-slot=chart-value]")].map((n) => Math.round(box(n).top)))]
  return {
    gap: Math.round(box(failovers.querySelector("[data-slot=chart-value]")).left - box(names(failovers).at(-1)).right),
    marks: names(ping).map((n) => { const mark = n.previousElementSibling; return Math.round(box(n).left - box(mark).right) }),
    tops,
    failoversLeft: Math.round(box(failovers).left),
    failoversRight: Math.round(box(failovers).right),
    past: Math.round(Math.max(...keys.map((k) => box(k).right), box(legend).right) - edge),
    top: Math.round(box(el.querySelector("[data-slot=chart]")).top),
    dashes: dashes.map((d) => (getComputedStyle(d).color === muted ? "muted" : "plain")),
    bare: dashes.filter((d) => !d.closest("[data-slot=chart-value]")).length,
  }
})

describe("a long list of servers", () => {
  test("17. 358 servers on All servers cost one screen-width listener, no popover at rest and no week read until a name opens its details", async () => {
    manyServers(358)
    const { page, context, close } = await open("")
    try {
      await context.addInitScript(() => {
        window.wideListeners = 0
        const add = MediaQueryList.prototype.addEventListener
        MediaQueryList.prototype.addEventListener = function (...args) {
          if (this.media.includes("768px")) window.wideListeners++
          return add.apply(this, args)
        }
      })
      await page.goto(daemon.url + "servers")
      await page.getByRole("button", { name: "Node 1x", exact: true }).waitFor()
      assert.ok((await page.evaluate(() => window.wideListeners)) <= 1, "one at most, however many rows")
      const weeks = () => requests("GET", "api/analytics").filter((r) => r.search.includes("lineage=l-")).length
      assert.equal(weeks(), 0)
      const name = page.getByRole("button", { name: "Node 7x", exact: true })
      await name.focus()
      await page.waitForTimeout(500)
      assert.equal(weeks(), 0, "a name reached reads no week")
      assert.equal(await name.evaluate((el) => el === document.activeElement), true, "and keeps the keys")
      await name.click()
      await until(() => weeks() === 1, "the details read the week")
    } finally {
      await close()
    }
  })
})

describe("the Servers table", () => {
  const H = (hours) => new Date(Date.now() - hours * 3600e3).toISOString()
  const names = (page) => page.locator("tbody tr td:nth-child(3)").allInnerTexts()

  test("17. Status, Country, Name, Source, Protocol, Ping, Stability and Used by, with no Score, best first", async () => {
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Frankfurt").waitFor()
      const headers = (await page.locator("thead th").allInnerTexts()).map((h) => h.replace(/\s+/g, " ").trim())
      assert.deepEqual(headers.slice(0, 8), ["Status", "Country", "Name", "Source", "Protocol", "Ping", "Stability", "Used by"], "Source shows with one source")
      assert.ok(!headers.some((x) => /Score|Up 7d/.test(x)), "All servers has no Score")
      assert.match(await rowOf(page, "Frankfurt").innerText(), /VLESS · TCP/)
      assert.equal(await page.getByRole("button", { name: "Group by config" }).count(), 0)
      assert.deepEqual((await names(page)).map((x) => x.trim()), ["Frankfurt", "Amsterdam", "Paris"], "best first by score")
    } finally {
      await close()
    }
  })

  test("17. a server's card on a tile says when a ping over a day old was measured, seen and heard, as its row in the table does", async () => {
    daemon.set({ catalogue: daemon.catalogue().map((l) => (l.id === "l-ams" ? { ...l, health: { ...l.health, pingAt: H(72) } } : l)) })
    const { page, close } = await open("")
    try {
      const fact = page.getByRole("button", { name: /^Server: Amsterdam/ }).first()
      assert.match(await fact.getAttribute("aria-label"), /Ping 15 \/ 21 ms, measured 3d ago\./)
      await fact.hover()
      assert.match(await card(page).innerText(), /Ping\s+15 \/ 21 ms\s+3d ago\s+Stability/)
    } finally {
      await close()
    }
  })

  test("17. best first puts a server whose checks fail last, as the daemon ranks it, whatever its score, after one with no score", async () => {
    daemon.set({
      catalogue: daemon.catalogue().map((l) => (l.id === "l-fra" ? { ...l, health: { ...l.health, verdict: "failed" } }
        : l.id === "l-par" ? server("l-par", "Paris", "FR", null) : l)),
    })
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Frankfurt").waitFor()
      assert.deepEqual((await names(page)).map((x) => x.trim()), ["Amsterdam", "Paris", "Frankfurt"], "a failing server ranks after one never measured")
    } finally {
      await close()
    }
  })

  test("17. another server coming to lead the list moves the rows, and leaves the keys on theirs", async () => {
    const { page, close } = await open("servers")
    try {
      const names = () => page.locator("tbody [data-slot=server-name]").allInnerTexts()
      await page.locator("tbody [data-slot=server-name]").first().waitFor()
      const [first, second] = await names()
      const name = rowOf(page, first).locator("[data-slot=server-name]")
      await name.focus()
      daemon.updateServers(daemon.catalogue().map((l) => (l.label === second ? { ...l, health: { ...l.health, score: 1 } } : l)))
      await until(async () => (await names())[0] === second, `${second} first`)
      assert.equal(await name.evaluate((el) => el === document.activeElement), true, `the keys still on ${first}`)
    } finally {
      await close()
    }
  })

  test("17. a server both missing and unsupported reads Unsupported alike in its row, its details and the Exit menu, which takes no pick of it, and offers no Test", async () => {
    /* A tick of a group whose box is set names it, so it stays in sight while missing. */
    daemon.set({
      catalogue: daemon.catalogue().map((l) => (l.id === "l-par" ? { ...l, presence: "missing", missingSince: new Date(Date.now() - 5 * 3600e3).toISOString(), supported: false } : l)),
      groups: new Map(daemon.groups().map((g) => [g.id, { ...g, members: { ...g.members, box: "ticked" }, ticked: [...new Set([...g.ticked, "l-par"])] }])),
    })
    const { page, close } = await open("servers")
    try {
      const row = rowOf(page, "Paris")
      await row.waitFor()
      const words = await row.innerText()
      assert.match(words, /Unsupported/)
      assert.doesNotMatch(words, /Missing/, "one word for the one standing")
      assert.equal(await row.getByRole("button", { name: /^Test/ }).count(), 0, "no Test")
      await row.getByRole("button", { name: "Paris", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Paris" })
      const unsupported = dialog.getByRole("button", { name: "Unsupported: Xray can’t run it" })
      await unsupported.waitFor()
      assert.equal((await unsupported.innerText()).trim(), "Unsupported", "the details header says what the row says")
      assert.equal(await dialog.getByRole("button", { name: /^Test/ }).count(), 0, "no Test in the details")
      await page.keyboard.press("Escape")
      await page.goto(daemon.url)
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const option = page.getByRole("dialog").locator('[data-value="server:l-par"]')
      await option.waitFor()
      assert.match(await option.innerText(), /Unsupported/)
      assert.doesNotMatch(await option.innerText(), /Missing/)
      assert.equal(await option.getAttribute("aria-disabled"), "true", "the menu takes no pick of it")
    } finally {
      await close()
    }
  })

  test("17. a press on a server's row anywhere but a control opens its details, as its name does, one dialog either way", async () => {
    const { page, close } = await open("servers")
    try {
      const row = rowOf(page, "Paris")
      await row.waitFor()
      const dialog = page.getByRole("dialog", { name: "Paris" })
      await row.locator("td[data-col=protocol]").click({ position: { x: 2, y: 2 } })
      await dialog.waitFor()
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "detached" })
      await row.getByRole("button", { name: "Paris", exact: true }).click()
      await dialog.waitFor()
      assert.equal(await page.getByRole("dialog").count(), 1, "the name's press opens one")
    } finally {
      await close()
    }
  })

  test("17. filters that hide every row end the table in No match with Clear filters, Clear filters still beside a search that finds rows of its own, and Clear search & filters beside one that finds none, which brings every row back", async () => {
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Paris").waitFor()
      const filter = await openFilter(page, "Country")
      await filter.getByRole("radio", { name: "is none of" }).click()
      for (const country of [/^Germany/, /^France/, /^Netherlands/]) await filter.getByRole("option", { name: country }).click()
      await page.keyboard.press("Escape")
      const line = page.locator("[data-slot=table-line]")
      await line.getByText("No servers match", { exact: true }).waitFor()
      await line.getByRole("button", { name: "Clear filters", exact: true }).waitFor()
      const search = page.getByRole("textbox", { name: "Search servers" })
      await search.fill("paris")
      await line.getByRole("button", { name: "Clear filters", exact: true }).waitFor()
      await search.fill("zzzz")
      await line.getByRole("button", { name: "Clear search & filters", exact: true }).click()
      await until(async () => (await page.locator("tbody tr").count()) === 3, "every row back")
      assert.equal(await page.getByRole("button", { name: "Edit Country filter" }).count(), 0, "the filter gone")
    } finally {
      await close()
    }
  })

  test("17. a Test's answer stands beside its gauge: the ping, or a Dot and Failed or Not run with the reason in its card; in the details the reading's age stands in the subtitle and Test has its word", async () => {
    const answer = { verdict: "succeeded" }
    const { page, close } = await open("servers", { width: 1280 })
    await page.route((url) => url.pathname.endsWith("/probe"), (route) => route.fulfill({ status: 200, contentType: "application/json", headers: { "Sidegate-Revision": "1" },
      body: JSON.stringify({ lineage: "l-fra", verdict: answer.verdict, pingMs: answer.verdict === "succeeded" ? 222 : null, newConnectionMs: null, at: new Date().toISOString() }) }))
    try {
      const row = rowOf(page, "Frankfurt")
      await row.getByRole("button", { name: "Test Frankfurt", exact: true }).click()
      await row.getByText("222 ms", { exact: true }).waitFor()
      for (const [verdict, words, reason] of [["failed", "Failed", "No response"], ["unknown", "Not run", "No route"]]) {
        answer.verdict = verdict
        await row.getByRole("button", { name: "Test Frankfurt", exact: true }).click()
        const shown = row.getByRole("button", { name: `${words}: ${reason}` })
        await shown.hover()
        await until(async () => (await card(page).innerText().catch(() => "")) === reason, `${words}'s reason in its card`)
        await page.mouse.move(0, 0)
      }
      await row.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      await dialog.getByText("Ping p50 / p95").waitFor()
      assert.equal(await dialog.locator("svg.lucide-history").count(), 0, "no redundant checked age in the details header")
      const labels = await dialog.locator("[data-slot=row] > span:first-child").allInnerTexts()
      assert.ok(labels.includes("Country") && labels.includes("Protocol") && labels.includes("Ping p50 / p95") && !labels.includes("Checked"), `structured table rows without Checked: ${labels.join(", ")}`)
      await dialog.getByRole("button", { name: "Test", exact: true }).click()
      await dialog.getByRole("button", { name: "Not run: No route" }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. a Test's Failed or Not run, its dot, word and gauge, stay inside the Test cell in either language, at the narrowest page that shows it", async () => {
    for (const [locale, test, words] of [["en-US", "Test Frankfurt", ["Failed", "Not run"]], ["ru-RU", "Проверить Frankfurt", ["Ошибка", "Не выполнен"]]]) {
      const answer = { verdict: "failed" }
      const { page, close } = await open("servers", { width: 1280, locale })
      await page.route((url) => url.pathname.endsWith("/probe"), (route) => route.fulfill({ status: 200, contentType: "application/json", headers: { "Sidegate-Revision": "1" },
        body: JSON.stringify({ lineage: "l-fra", verdict: answer.verdict, pingMs: null, newConnectionMs: null, at: new Date().toISOString() }) }))
      try {
        const row = rowOf(page, "Frankfurt")
        await row.waitFor()
        /* The page's main at 45.5rem, the narrowest that still shows Test. */
        const main = await page.locator("[data-slot=main]").evaluate((m) => m.getBoundingClientRect().width)
        await page.setViewportSize({ width: 1280 - Math.round(main) + 728, height: 900 })
        await until(async () => Math.round(await page.locator("[data-slot=main]").evaluate((m) => m.getBoundingClientRect().width)) === 728, "main at 45.5rem")
        const cell = row.locator("td[data-col=test]")
        assert.ok(await cell.isVisible(), `${locale}: Test shows at 45.5rem`)
        for (const [verdict, word] of [["failed", words[0]], ["unknown", words[1]]]) {
          answer.verdict = verdict
          await row.getByRole("button", { name: test, exact: true }).click()
          await cell.getByText(word, { exact: true }).waitFor()
          const fits = await cell.evaluate((td, test) => {
            const box = td.getBoundingClientRect()
            const dot = td.querySelector("span.rounded-full").getBoundingClientRect()
            const gauge = td.querySelector(`button[aria-label="${test}"]`).getBoundingClientRect()
            return { cell: [box.left, box.right], dot: [dot.left, dot.width], gauge: gauge.right }
          }, test)
          assert.ok(fits.dot[1] === 8 && fits.dot[0] >= fits.cell[0] && fits.gauge <= fits.cell[1], `${locale} ${word}: its dot and gauge inside the cell, ${JSON.stringify(fits)}`)
        }
      } finally {
        await close()
      }
    }
  })

  test("17. a Test with no answer for 30 s is its toast over the open details, whose Retry takes the press, and the details stay to show the answer", async () => {
    const { page, close } = await open("servers", { width: 1280, clock: true })
    try {
      let down = true
      await page.route("**/api/servers/l-fra/probe", (r) => (down ? r.abort() : r.continue()))
      await rowOf(page, "Frankfurt").getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      await dialog.getByText("Ping p50 / p95").waitFor()
      await dialog.getByRole("button", { name: "Test", exact: true }).click()
      await page.clock.fastForward(31_000)
      const said = toast(page, "timed out")
      await said.waitFor()
      down = false
      await said.getByRole("button", { name: "Retry" }).click({ timeout: 2_000 })
      await dialog.getByText("222 ms", { exact: true }).waitFor()
      assert.equal(await dialog.isVisible(), true, "the press on the toast leaves the details open")
    } finally {
      await close()
    }
  })

  test("17. a Test's answer stands its minute and then goes, so a one-off answer never reads as current", async () => {
    const { page, close } = await open("servers", { width: 1280, clock: true })
    try {
      const row = rowOf(page, "Frankfurt")
      await row.getByRole("button", { name: "Test Frankfurt", exact: true }).click()
      await row.getByText("222 ms", { exact: true }).waitFor()
      await page.clock.fastForward(30_000)
      assert.equal(await row.getByText("222 ms", { exact: true }).count(), 1, "half a minute on, it stands")
      await page.clock.fastForward(31_000)
      await row.getByText("222 ms", { exact: true }).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. a server's dialog gives the reason for its standing to the keyboard and a screen reader", async () => {
    const frankfurt = server("l-fra", "Frankfurt", "DE", 9)
    daemon.set({ catalogue: [server("l-ams", "Amsterdam", "NL", 15), { ...frankfurt, supported: false }] })
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Frankfurt").getByRole("button", { name: "Frankfurt", exact: true }).click()
      await page.getByRole("dialog").getByText("Unsupported", { exact: true }).waitFor()
      let reached = false
      for (let i = 0; i < 20 && !reached; i++) {
        await page.keyboard.press("Tab")
        reached = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Unsupported: Xray can’t run it")
      }
      assert.ok(reached, "Tab reaches the status, and its reason is part of its name")
      await until(async () => (await card(page).innerText().catch(() => "")) === "Xray can’t run it", "focus opens the reason's card")
    } finally {
      await close()
    }
  })

  test("17. a server with failovers and no reading this week shows Failovers and their count over the empty frame and its failover lines in its details", async () => {
    const health = { ...server("l-fra", "Frankfurt", "DE", 9).health, incidents7d: 3 }
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9, { health }), server("l-ams", "Amsterdam", "NL", 15, { health: { ...health, incidents7d: 4 } })], analytics: failoversOnly })
    const { page, close } = await open("servers")
    try {
      await page.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog")
      /* The frame stands while the week is read too, with a spinner in the dash's place. */
      await dialog.getByLabel("No reading in 7 days").waitFor()
      assert.equal(await readoutOf(dialog), "7d Failovers 2", "the window and the week's failovers, the ping keys held unseen")
      assert.equal(await dialog.locator("[data-slot=chart-frame] .recharts-reference-line").count(), 2, "the frame draws the week's two failover lines")
    } finally {
      await close()
    }
  })

  /** A week of pings for Frankfurt, read slowly, and the heights `selector` takes frame by frame. */
  const at = (h) => new Date(Math.floor((Date.now() - h * 3600e3) / 21600e3) * 21600e3).toISOString()
  const pinged = (lineage) => (h) => ({
    start: at(h), source: "aurora", lineage, country: "DE", uploaded: 0, downloaded: 0, probeSuccesses: 10, probeAttempts: 10, wanExcluded: 0, unknown: 0,
    pingMedianMs: 9, pingP95Ms: 13, newConnectionMedianMs: 27, forcedSwitchAways: 0, servedSeconds: 21600, incidents: 0, managementTrafficIncluded: false,
  })
  const weekOfPings = (from, to, step, lineages) => (lineages.includes("l-fra") ? [0, 6, 12, 24, 30, 48].map(pinged("l-fra")) : [])
  /** Frankfurt's week with two failovers in it and no reading, and Amsterdam's with failed checks alone. */
  const failoversOnly = (from, to, step, lineages) => [30, 80].map((h) => ({ ...pinged("l-fra")(h), pingMedianMs: null, pingP95Ms: null, probeSuccesses: 0, forcedSwitchAways: 1 }))
    .concat([{ ...pinged("l-ams")(30), pingMedianMs: null, pingP95Ms: null, probeSuccesses: 0 }]).filter((b) => lineages.includes(b.lineage))
  const SLOW_READ = { "api/analytics": 800 }
  const watchHeights = (page, selector) => page.evaluate((sel) => {
    window.heights = []
    const watch = window.watch = (window.watch ?? 0) + 1
    const frame = () => {
      if (window.watch !== watch) return
      const el = document.querySelector(sel)
      const h = el ? el.offsetHeight : null
      if (window.heights.length === 0 || window.heights.at(-1) !== h) window.heights.push(h)
      requestAnimationFrame(frame)
    }
    frame()
  }, selector)
  const heightsSeen = (page) => page.evaluate(() => window.heights)

  test("17. hovering or tabbing onto a server's name reads no week and opens no card; its click opens the details with the week's chart", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9), server("l-ams", "Amsterdam", "NL", 15)], analytics: weekOfPings })
    const { page, close } = await open("servers")
    try {
      const name = page.getByRole("button", { name: "Frankfurt", exact: true })
      await name.waitFor()
      const weeks = () => requests("GET", "api/analytics").filter((r) => r.search.includes("lineage=l-")).length
      const floating = () => page.locator("[data-radix-popper-content-wrapper], [role=tooltip], [data-slot=chart]").count()
      await name.hover()
      await page.waitForTimeout(600)
      assert.deepEqual([weeks(), await floating()], [0, 0], "a hover reads no week and opens nothing")
      await page.mouse.move(0, 0)
      await page.getByRole("textbox", { name: "Search servers" }).focus()
      for (let i = 0; i < 40 && !(await name.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab")
      assert.equal(await name.evaluate((el) => el === document.activeElement), true, "Tab reaches the name")
      await page.waitForTimeout(600)
      assert.deepEqual([weeks(), await floating()], [0, 0], "nor does the keys' focus")
      await name.click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      await weekDrawn(dialog)
      assert.equal(await dialog.locator("svg.recharts-surface").count(), 1, "the details hold the week's chart")
      assert.equal(weeks(), 1, "read once, for the details")
    } finally {
      await close()
    }
  })

  test("17. a server's details read 7d and the week's failovers over its chart at rest, name the seven local days ending today, today's bold, and on a place read its six hours, its failovers and its pair in whole ms, in the line that was there", async () => {
    const fractional = (from, to, step, lineages) => weekOfPings(from, to, step, lineages).map((b) => ({ ...b, pingMedianMs: 67.39099999999999, pingP95Ms: 69.601 }))
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: fractional })
    const { page, close } = await open("servers")
    try {
      await page.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const card = page.getByRole("dialog")
      await weekDrawn(card)
      await card.evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      assert.equal(await readoutOf(card), "7d p50 p95 Failovers 0", "at rest: the window, the ping keys, and the week's failovers on one line")
      const window = card.locator("[data-slot=chart-window]")
      assert.equal(await toneOf(window), "muted", "the window is muted, as a source's week has it")
      const rest = await readoutBoxes(card)
      assert.equal(rest.tops.length, 1, `single-line readout at rest: ${JSON.stringify(rest.tops)}`)
      assert.ok((await card.locator("[data-key=ping]").boundingBox()).y < (await card.locator("[data-slot=chart]").boundingBox()).y, "the keys stand over the plot")
      const chart = card.locator("[data-slot=chart]")
      const box = await chart.boundingBox()
      for (const x of [0.9, 0.92]) await page.mouse.move(box.x + box.width * x, box.y + box.height * 0.5)
      await until(async () => (await window.innerText()) !== "7d", "the readout reads the place")
      const words = await readoutOf(card)
      assert.match(words, /^\w{3} \d\d:\d\d–\d\d:\d\d 67 \/ 70 ms Failovers 0$/, `its six hours, and its pair in whole ms: ${words}`)
      assert.equal(await card.locator("[data-slot=chart-band]").count(), 1, "the band marks the place")
      assert.equal((await readoutBoxes(card)).failoversRight, rest.failoversRight, "Failovers stays pinned at right")
      assert.equal(await page.locator(".recharts-tooltip-wrapper, [data-slot=week-tip]").count(), 0, "no tooltip stands anywhere")
      await page.mouse.move(box.x + 2, box.y - 4)
      await until(async () => (await window.innerText()) === "7d", "a mouse leaving the plot returns to the week at once")
      const letters = await card.locator("[data-slot=day-letter]").evaluateAll((all) => all.map((t) => (t.classList.contains("font-semibold") ? `*${t.textContent}` : t.textContent)))
      const days = [6, 5, 4, 3, 2, 1, 0].map((n) => { const d = new Date(); d.setDate(d.getDate() - n); return `${n === 0 ? "*" : ""}${d.toLocaleDateString("en-US", { weekday: "short" }).slice(0, 2)}` })
      assert.deepEqual(letters, days, "the seven local days ending today, today's bold")
    } finally {
      await close()
    }
  })

  /** A week at the drawing's evening: four digits in the last six hours with two failovers, p50 alone in the six before, none in the
   * six before those, then 70 / 104 ms, and 60 / 80 ms from there back. */
  const EVENING_PLACE = Math.floor(EVENING / 21600e3) * 21600e3
  const slowWeek = (from, to, step, lineages) => (lineages.includes("l-fra") ? Array.from({ length: 28 }, (_, i) => ({
    ...pinged("l-fra")(0), start: new Date(EVENING_PLACE - i * 21600e3).toISOString(), forcedSwitchAways: i === 0 ? 2 : 0,
    ...[{ pingMedianMs: 1204, pingP95Ms: 3980 }, { pingMedianMs: 1204, pingP95Ms: null }, { pingMedianMs: null, pingP95Ms: null, probeSuccesses: 0 }, { pingMedianMs: 70, pingP95Ms: 104 }][i] ?? { pingMedianMs: 60, pingP95Ms: 80 },
  })) : [])
  /** Rests the pointer on the place `back` six hours before the last of the chart in `scope`, and waits for the readout to read it. */
  const placeAt = async (page, scope, back) => {
    const box = await scope.locator("[data-slot=chart]").boundingBox()
    const x = box.x + 56 + ((27 - back + 0.5) * (box.width - 56 - 4)) / 28
    const before = await readoutOf(scope)
    for (const dx of [0, 1]) await page.mouse.move(x + dx, box.y + 40)
    await until(async () => (await readoutOf(scope)) !== before, "the readout reads the place")
    return readoutOf(scope)
  }

  test("17. a server's readout holds its single line through rest, a place, one with no reading, 1204 / 3980 ms and 1204 / — ms, in the details at 1280 px and 390 px: window and p50/p95 legend at rest, bucket hours and pair while scrubbing, Failovers pinned at right, nothing leaves the card, the chart's top stays, and a missing figure is the muted dash", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: slowWeek })
    await inMoscow(async () => {
      for (const width of [1280, 390]) {
        const { page, close } = await openAtEvening("servers", width)
        try {
          await page.getByRole("button", { name: "Frankfurt", exact: true }).click()
          const scope = page.getByRole("dialog")
          await weekDrawn(scope)
          await scope.evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)))
          const label = `details at ${width} px`
          assert.equal(await readoutOf(scope), "7d p50 p95 Failovers 2", `${label}: at rest`)
          const rest = await readoutBoxes(scope)
          assert.deepEqual({ gap: rest.gap, marks: rest.marks, lines: rest.tops.length, bare: rest.bare }, { gap: 4, marks: [4, 4], lines: 1, bare: 0 }, `${label}: at rest`)
          assert.ok(rest.past <= 0, `${label}: the line inside the card at rest, ${rest.past} px past`)
          for (const [back, want, dashes] of [[3, "70 / 104 ms Failovers 0", []], [2, "Failovers 0", []], [0, "1204 / 3980 ms Failovers 2", []], [1, "1204 / — ms Failovers 0", ["muted"]]]) {
            const words = await placeAt(page, scope, back)
            assert.match(words, new RegExp(`^\\w{3} \\d\\d:\\d\\d–\\d\\d:\\d\\d ${want.replace(/[/]/g, "\\/")}$`), `${label}: ${words}`)
            const now = await readoutBoxes(scope)
            assert.deepEqual({ gap: now.gap, tops: now.tops, failoversLeft: now.failoversLeft, failoversRight: now.failoversRight, top: now.top, dashes: now.dashes, bare: now.bare },
              { gap: 4, tops: rest.tops, failoversLeft: rest.failoversLeft, failoversRight: rest.failoversRight, top: rest.top, dashes, bare: 0 }, `${label}, ${want}`)
            assert.ok(now.past <= 0, `${label}, ${want}: nothing leaves the card, ${now.past} px past`)
          }
        } finally {
          await close()
        }
      }
    })
  })

  test("17. on a phone a tap on a server's chart in details reads its place and keeps it after the finger lifts, and a tap off the plot returns to 7d", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: weekOfPings })
    const pinged = /^\w{3} \d\d:\d\d–\d\d:\d\d 9 \/ 13 ms Failovers 0$/
    const { page, close } = await open("servers", { width: 390, touch: true })
    try {
      await page.getByRole("button", { name: "Frankfurt", exact: true }).tap()
      const scope = page.getByRole("dialog")
      await weekDrawn(scope)
      await scope.evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      const window = scope.locator("[data-slot=chart-window]")
      const box = await scope.locator("[data-slot=chart]").boundingBox()
      const placeX = (back) => box.x + 56 + ((27 - back + 0.5) * (box.width - 60)) / 28
      const y = box.y + 40
      await page.touchscreen.tap(placeX(0), y)
      await until(async () => (await window.innerText()) !== "7d", "a tap reads its place")
      const read = await readoutOf(scope)
      assert.match(read, pinged)
      await page.waitForTimeout(600)
      assert.equal(await readoutOf(scope), read, "the place stays after the finger lifts")
      assert.equal(await scope.locator("[data-slot=chart-band]").count(), 1, "and its band")
      await page.touchscreen.tap(placeX(0), y)
      await page.waitForTimeout(600)
      assert.equal(await readoutOf(scope), read, "a second tap on the same place reads it still")
      await page.touchscreen.tap(placeX(2), y)
      await until(async () => ![read, "7d"].includes(await window.innerText()) && pinged.test(await readoutOf(scope)), "a tap on another place reads that place")
      await page.waitForTimeout(600)
      assert.match(await readoutOf(scope), pinged, "and keeps it")
      assert.notEqual(await readoutOf(scope), read)
      await page.touchscreen.tap(placeX(0), box.y + box.height - 6)
      await until(async () => (await window.innerText()) === "7d", "a tap on the axis returns to the week")
      await page.touchscreen.tap(placeX(0), y)
      await until(async () => (await window.innerText()) !== "7d", "after the axis, a tap on the plot reads its place again")
      await page.waitForTimeout(600)
      assert.equal(await readoutOf(scope), read, "and keeps it")
      await scope.getByText("Ping p50 / p95", { exact: true }).tap()
      await until(async () => (await window.innerText()) === "7d", "a tap off the chart returns to the week")
      assert.equal(await scope.locator("[data-slot=chart-band]").count(), 0)
      await page.touchscreen.tap(placeX(0), y)
      await until(async () => (await readoutOf(scope)) === read, "and the next tap on the plot reads its place")
      assert.equal(await scope.count(), 1, "open through every tap")
    } finally {
      await close()
    }
  })

  test("17. the arrow keys move the place on a server's focused chart in its details, Home and End take the ends, and leaving it returns to 7d", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: slowWeek })
    await inMoscow(async () => {
      const { page, close } = await openAtEvening("servers", 1280)
      try {
        await page.getByRole("button", { name: "Frankfurt", exact: true }).click()
        const dialog = page.getByRole("dialog")
        await weekDrawn(dialog)
        const chart = dialog.getByRole("group", { name: "The week by six hours" })
        await chart.focus()
        const window = dialog.locator("[data-slot=chart-window]")
        await page.keyboard.press("ArrowLeft")
        await until(async () => /1204 \/ 3980 ms Failovers 2$/.test(await readoutOf(dialog)), "from the week, ArrowLeft takes the last place")
        await page.keyboard.press("ArrowLeft")
        await until(async () => /1204 \/ — ms Failovers 0$/.test(await readoutOf(dialog)), "and the one before it")
        await page.keyboard.press("ArrowRight")
        await until(async () => /1204 \/ 3980 ms Failovers 2$/.test(await readoutOf(dialog)), "ArrowRight moves back")
        await page.keyboard.press("Home")
        const first = await window.innerText()
        await page.keyboard.press("ArrowLeft")
        await page.waitForTimeout(100)
        assert.equal(await window.innerText(), first, "the first place is the end")
        await page.keyboard.press("Tab")
        await until(async () => (await window.innerText()) === "7d", "leaving the chart returns to the week")
      } finally {
        await close()
      }
    })
  })

  test("17. a server's dialog opens at once, its week's frame spinning, and keeps its height while the week is read", async () => {
    for (const [label, analytics] of [["no probes", () => []], ["a week of pings", weekOfPings]]) {
      daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics, readDelay: SLOW_READ })
      const { page, close } = await open("servers")
      try {
        const name = page.getByRole("button", { name: "Frankfurt", exact: true })
        await name.waitFor()
        await watchHeights(page, "[data-slot=dialog-content]")
        await name.click()
        await page.getByRole("dialog").getByRole("status", { name: "Loading 7-day history" }).waitFor()
        assert.equal(await page.getByRole("dialog").getByText("Ping p50 / p95", { exact: true }).isVisible(), true, `${label}: its facts stand while the week is read`)
        await (label === "no probes" ? page.getByRole("dialog").getByLabel("No reading in 7 days") : page.getByRole("dialog").getByText("Failovers")).waitFor()
        await page.waitForTimeout(500)
        const heights = await heightsSeen(page)
        assert.equal(heights.length, 2, `${label}: closed, then one height: ${heights}`)
        assert.equal(heights[0], null, label)
      } finally {
        await close()
      }
    }
  })

  test("17. a server's details with nothing in their week draw the chart's frame, its days, its ms and the muted dash", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: () => [] })
    const { page, close } = await open("servers")
    try {
      await page.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const frame = page.getByRole("dialog").locator("[data-slot=chart-frame]")
      await frame.getByLabel("No reading in 7 days").waitFor()
      const words = (await frame.innerText()).replace(/\s+/g, " ").trim()
      assert.match(words, /\bms\b/, `the axis's unit: ${words}`)
      assert.match(words, /—$/, "the muted dash")
      /* The week is 28 six-hour buckets aligned to UTC, which touch eight local days off UTC: the axis names the seven ending today. */
      assert.equal(await frame.locator("[data-slot=day-letter]").count(), 7, "and the week's seven days")
    } finally {
      await close()
    }
  })

  /** Past the two seconds a read stays fresh. */
  const STALE_MS = 2300

  test("17. a server's dialog opened again after its week went stale shows the new read and not the stale week, and keeps one height", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: () => [], readDelay: SLOW_READ })
    const { page, close } = await open("servers", { width: 360 })
    try {
      const name = page.getByRole("button", { name: "Frankfurt", exact: true })
      await name.click()
      await page.getByRole("dialog").getByLabel("No reading in 7 days").waitFor()
      await page.keyboard.press("Escape")
      await page.getByRole("dialog").waitFor({ state: "hidden" })
      await page.mouse.move(0, 0)
      await page.waitForTimeout(STALE_MS)
      daemon.set({ analytics: weekOfPings })
      await watchHeights(page, "[data-slot=dialog-content]")
      await name.click()
      await page.getByRole("dialog").getByText("Failovers").waitFor()
      await page.waitForTimeout(500)
      assert.equal(await page.getByRole("dialog").getByLabel("No reading in 7 days").count(), 0, "the new week's pings, not the stale empty week")
      assert.ok(await page.getByRole("dialog").locator(".recharts-line").count() > 0, "the new week's ping lines")
      const heights = await heightsSeen(page)
      assert.equal(heights.length, 2, `closed, then one height: ${heights}`)
      assert.equal(heights[0], null)
    } finally {
      await close()
    }
  })

  test("17. search reads only the words a row shows", async () => {
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Paris").waitFor()
      await page.getByPlaceholder("Search").fill("false")
      await page.getByText("No servers match").waitFor()
      await page.getByPlaceholder("Search").fill("france  PAR")
      await until(async () => (await page.locator("tbody tr").count()) === 1, "only Paris")
    } finally {
      await close()
    }
  })

  test("17. the dot's header filters All servers by status, hiding rows, and a source's tab has no Status filter", async () => {
    daemon.set({ catalogue: auroraWithDown("l-fra") })
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Paris").waitFor()
      const dialog = await openFilter(page, "Status")
      assert.deepEqual((await dialog.locator("label").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim()), ["Online 2", "Offline 1", "Unchecked 0"])
      assert.equal(await dialog.getByRole("combobox").count(), 0, "three values need no search")
      await dialog.getByRole("checkbox", { name: /Offline/ }).click()
      await page.keyboard.press("Escape")
      await until(async () => (await page.locator("tbody tr").count()) === 1, "only the failing server")
      await page.getByRole("group", { name: "Status filter" }).waitFor()
      await page.goto(daemon.url + "sources/aurora")
      await rowOf(page, "Paris").waitFor()
      assert.equal(await page.getByRole("button", { name: "Filter servers by Status" }).count(), 0, "a source's tab has no Status filter")
    } finally {
      await close()
    }
  })

  test("17. a dormant server reads Unchecked, greyed, with its age, and its ping is muted, its card saying when it was measured", async () => {
    const health = { ...server("l-ams", "Amsterdam", "NL", 15).health, current: false, checkedAt: H(12 * 24), pingAt: H(12 * 24) }
    daemon.set({ catalogue: [server("l-ams", "Amsterdam", "NL", 15, { health }), server("l-fra", "Frankfurt", "DE", 9)] })
    const { page, close } = await open("servers")
    try {
      const row = rowOf(page, "Amsterdam")
      const mark = row.getByRole("button", { name: "Unchecked · Last checked 12d ago", exact: true })
      await mark.waitFor()
      assert.equal(await mark.locator(".grayscale").count(), 1)
      assert.equal(await cardWords(mark), "Unchecked\nLast checked 12d ago")
      const old = row.getByRole("button", { name: "15 / 21 ms, measured 12d ago", exact: true })
      assert.match(await old.getAttribute("class"), /text-muted-foreground/)
      await old.focus()
      await until(async () => (await card(page).innerText().catch(() => "")) === "12d ago", "its card says how old")
      assert.doesNotMatch(await shownWords(row), /ago/, "the age is in the card alone")
      const fresh = rowOf(page, "Frankfurt").locator("td span[title='9 / 13 ms']")
      assert.equal(await fresh.count(), 1, "a current ping has no age")
      assert.doesNotMatch(await fresh.getAttribute("class") ?? "", /text-muted-foreground/)
      assert.equal(await rowOf(page, "Frankfurt").getByRole("img", { name: "Online", exact: true }).count(), 1, "a current server's dot has no more to say than its word")
      await row.getByRole("button", { name: "Amsterdam", exact: true }).click()
      const details = page.getByRole("dialog", { name: "Amsterdam" })
      assert.equal(await cardWords(details.getByRole("button", { name: "Unchecked · Last checked 12d ago", exact: true })), "Unchecked\nLast checked 12d ago", "its own details' dot too")
      assert.ok(await details.isVisible(), "and Esc closed the card alone")
    } finally {
      await close()
    }
  })

  test("17. a group's tab lists its members in the order the daemon sends, then the rows its rule leaves out in feed order", async () => {
    daemon.addAcme()
    const among = (values) => ({ not: false, values })
    const members = { sources: among(["acme"]), countries: among(["DE", "NL", "SE"]), protocols: among([]), include: "", exclude: "", box: null }
    const sent = groupView("lw", 1, { name: "Acme Europe", members }, [], daemon.catalogue())
    /* The daemon puts a member the group left in the last 5 minutes last, so its order is neither best first nor feed order. */
    const order = [...sent.order.slice(1), sent.order[0]]
    daemon.set({ groups: new Map([["lw", { ...sent, order, firstChoice: order[0] }]]) })
    const { servers, source: lw } = acme()
    const place = new Map(lw.feed.configs.map((c) => [c.key, c.place]))
    const first = (s) => s.seen.map((x) => [place.get(x.configKey), x.position]).toSorted((a, b) => a[0] - b[0] || a[1] - b[1])[0]
    const left = servers.filter((s) => !order.includes(s.id)).toSorted((a, b) => first(a)[0] - first(b)[0] || first(a)[1] - first(b)[1])
    const label = (id) => daemon.catalogue().find((s) => s.id === id).label
    const { page, close } = await open("groups/lw")
    try {
      await showOthers(page)
      await rowOf(page, "USA · proxy").waitFor()
      assert.equal(order.length, 6, `the rule holds six servers: ${order}`)
      const want = [...order.map((id) => `+:${label(id)}`), ...["Amsterdam", "Frankfurt", "Paris"].map((n) => `-:${n}`), ...left.map((s) => `-:${s.label}`)]
      assert.deepEqual((await tableOf(page)).rows.map((r) => r.replace(/\n.*/s, "")), want)
    } finally {
      await close()
    }
  })

  test("17. at 1280 px a short name's button hugs its words, with no overhang past them, and its row keeps its height", async () => {
    daemon.set({ catalogue: [server("l-ber", "Berlin", "DE", 12), ...daemon.catalogue()] })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await rowOf(page, "Berlin").waitFor()
      const [button, words, tr] = await rowOf(page, "Berlin").evaluate((tr) => {
        const b = tr.querySelector("[data-slot=server-name]")
        return [b, b.querySelector("span"), tr].map((el) => el.getBoundingClientRect().toJSON())
      })
      assert.ok(button.width < 64, `Berlin's button is ${button.width}px wide`)
      assert.ok(button.width - words.width <= 8.5, `its ${button.width}px hugs its ${words.width}px of words`)
      assert.ok(tr.height <= 41, `the row is ${tr.height}px tall`)
    } finally {
      await close()
    }
  })

  test("17. at 360 px the row a group is on is marked and tinted, though it isn't the first row and Used by is hidden, its name flush with the others'", async () => {
    const { page, close } = await open("groups/all-aurora", { width: 360 })
    try {
      await rowOf(page, "Paris").waitFor()
      assert.deepEqual((await page.locator("tbody tr td:nth-child(4)").allInnerTexts()).map((x) => x.trim()), ["Frankfurt", "Amsterdam", "Paris"], "the daemon's order puts the server in use second")
      assert.equal(await page.locator("thead th", { hasText: "Used by" }).isVisible(), false, "Used by is hidden")
      assert.deepEqual(await page.locator("tbody tr").evaluateAll((trs) => trs.map((tr) => tr.getAttribute("data-in-use"))), [null, "true", null], "only the row in use is marked")
      assert.equal(await page.locator("tbody").getByRole("img", { name: /^Used by: / }).count(), 0, "no second dot beside the name")
      const looks = await page.locator("tbody tr").evaluateAll((trs) => trs.map((tr) => getComputedStyle(tr).backgroundColor))
      assert.ok(looks[1] !== looks[0] && looks[0] === looks[2], `only the row in use is tinted: ${looks}`)
      const lefts = await page.locator("tbody tr td:nth-child(4) [data-slot=server-name]").evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().left)))
      assert.equal(lefts.length, 3)
      assert.ok(lefts.every((l) => l === lefts[0]), `every name starts at one edge: ${lefts}`)
    } finally {
      await close()
    }
  })

  test("17. a group's header line is its entity icon, its name and its troubles in their words and colours, with no count or ping, and a quiet week nothing", async () => {
    const group = daemon.group("all-aurora")
    daemon.set({ groups: new Map([["all-aurora", { ...group, moves7d: 8 }]]) })
    const { page, close } = await open("groups/all-aurora")
    try {
      const heading = page.locator("[data-slot=group-heading]")
      await heading.getByRole("img").first().waitFor()
      await page.locator("tbody tr").first().waitFor()
      assert.doesNotMatch(await heading.innerText(), /up|ms|\d/, "the table shows each server's dot and ping")
      assert.equal(await page.getByText(/failover/).count(), 0, "under 14 failovers is quiet")
      daemon.set({ groups: new Map([["all-aurora", { ...group, moves7d: 15 }]]) })
      await page.reload()
      const trouble = page.getByText("15 failovers in 7d", { exact: true }).first()
      await trouble.waitFor()
      assert.equal(await toneOf(trouble), "warn")
    } finally {
      await close()
    }
  })

  test("17. a group's header icon carries its first choice standing as accessible text, and its rows show per-server dots", async () => {
    daemon.set({ catalogue: auroraWithDown("l-fra") })
    const { page, close } = await open("groups/all-aurora")
    try {
      const rows = page.locator("tbody tr")
      await until(async () => (await rows.count()) === 3, "the group's three rows")
      await rowOf(page, "Frankfurt").getByRole("img", { name: "Offline", exact: true }).waitFor()
      for (const name of ["Amsterdam", "Paris"]) await rowOf(page, name).getByRole("img", { name: "Online", exact: true }).waitFor()
      const mark = page.locator("[data-slot=group-heading]").getByRole("img", { name: "First choice: Offline", exact: true })
      await mark.waitFor()
      assert.equal(await mark.locator("[data-entity=group]").count(), 1, "group heading uses unified Layers entity mark")
    } finally {
      await close()
    }
  })

  test("17. a group reads Unchecked while nothing probed its first choice lately", async () => {
    const fra = server("l-fra", "Frankfurt", "DE", 9)
    daemon.set({ catalogue: [server("l-ams", "Amsterdam", "NL", 15), { ...fra, health: { ...fra.health, current: false, checkedAt: H(3) } }, server("l-par", "Paris", "FR", 19)] })
    const { page, close } = await open("groups/all-aurora")
    try {
      await rowOf(page, "Frankfurt").getByRole("button", { name: "Unchecked · Last checked 3h ago", exact: true }).waitFor()
      await page.locator("[data-slot=group-heading]").getByRole("img", { name: "First choice: Unchecked · Last checked 3h ago", exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. a server's details show no score, their facts as rows each value 12 px after the names, and the readout over the chart, its days told apart", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: weekOfPings })
    const { page, close } = await open("servers")
    try {
      await page.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog")
      await weekDrawn(dialog)
      const words = await dialog.innerText()
      assert.doesNotMatch(words, /Score|× 1\.04|Failures/, "no score: Ping and Stability are its parts; and no Failures count")
      /* The dialog's opening zoom ends first, so every box is measured at one scale. */
      await dialog.evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      const rows = await rowsOf(dialog)
      assert.deepEqual(rows.map((r) => r.words.split(" ")[0]), ["Country", "Protocol", "Ping", "Stability", "Used"])
      const names = Math.max(...rows.map((r) => r.name))
      assert.deepEqual(rows.map((r) => Math.round(r.value - names)), rows.map(() => 0), "each value cell meets the label column's vertical divider flush")
      /* No row's value reaches into the next's, so a press of one is never taken by its neighbour. */
      const spans = await dialog.locator("[data-slot=row] > :last-child").evaluateAll((cells) => cells.map((c) => {
        const boxes = [c, ...c.querySelectorAll("button")].map((el) => el.getBoundingClientRect())
        return { top: Math.min(...boxes.map((b) => b.top)), bottom: Math.max(...boxes.map((b) => b.bottom)) }
      }))
      spans.slice(1).forEach((s, i) => assert.ok(s.top >= spans[i].bottom - 0.5, `row ${i + 2} starts below row ${i + 1}: ${s.top} < ${spans[i].bottom}`))
      const readout = await readoutOf(dialog)
      assert.equal(readout, "7d p50 p95 Failovers 0", "the readout, its window once")
      assert.equal(await toneOf(dialog.locator("[data-slot=chart-window]")), "muted")
      assert.doesNotMatch(words, /Incidents|Up 7d/)
      const days = await dialog.locator(".recharts-xAxis text").evaluateAll((ticks) => ticks.map((t) => t.textContent))
      const named = days.slice(1)
      assert.equal(new Set(named).size, named.length, `the axis tells its days apart: ${days.join(" ")}`)
      assert.ok(days.every((d) => /^[A-Z][a-z]$/.test(d)), `each by its two letters: ${days.join(" ")}`)
    } finally {
      await close()
    }
  })

  test("17. a source's week reads its days in use from served time and its failovers from the analytics, and says when nothing used it", async () => {
    const at = (h) => new Date(Math.floor((Date.now() - h * 3600e3) / 21600e3) * 21600e3).toISOString()
    const bucket = (start, servedSeconds, forcedSwitchAways, probeSuccesses) => ({
      start, source: "aurora", lineage: "l-fra", country: "DE", uploaded: 0, downloaded: 0, probeSuccesses, probeAttempts: servedSeconds / 60, wanExcluded: 0, unknown: 0,
      pingMedianMs: 9, pingP95Ms: 13, newConnectionMedianMs: 27, forcedSwitchAways, servedSeconds, incidents: forcedSwitchAways, managementTrafficIncluded: false,
    })
    daemon.set({ analytics: () => [bucket(at(30), 21600, 2, 359), bucket(at(6), 10800, 0, 179)] })
    const { page, close } = await open("sources/aurora")
    try {
      const week = weekButton(page)
      assert.match(await week.getAttribute("aria-label"), /^7d: 2 failovers in the last 7 days, in use on [12] of them$/)
      await week.hover()
      assert.match(await weekPlace(page, { failover: 0 }), /^\w{3} \d\d:\d\d–\d\d:\d\d Failovers 2 In use 15m$/, "its six hours with failovers, and the quarter hour in use")
      assert.doesNotMatch(await card(page).innerText(), /%|Probe| h in use/)
      daemon.set({ analytics: () => [] })
      await page.reload()
      await until(async () => (await weekButton(page).getAttribute("aria-label").catch(() => "")) === "7d: No failovers in the last 7 days, not in use", "nothing used it")
    } finally {
      await close()
    }
  })
})

describe("the Servers table at rest", () => {
  test("17. an offline server's row says so by its dot, heard as Offline, its tint and its struck last ping, with no pill beside its name", async () => {
    const frankfurt = server("l-fra", "Frankfurt", "DE", 9)
    daemon.set({ catalogue: [server("l-ams", "Amsterdam", "NL", 15), { ...frankfurt, health: { ...frankfurt.health, verdict: "failed" } }] })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const down = rowOf(page, "Frankfurt")
      await down.locator("[data-col=ping] .line-through").waitFor()
      assert.equal(await page.locator("[data-slot=offline-tag]").count(), 0, "no Offline pill anywhere")
      assert.equal(await down.locator("[data-col=status] [role=img]").getAttribute("aria-label"), "Offline", "the dot heard as Offline")
      assert.match(await down.locator("[data-col=status] [role=img]").getAttribute("title"), /^Offline/, "and so on hover")
      assert.equal(await down.getAttribute("data-offline"), "true")
      assert.notEqual(await down.evaluate((tr) => getComputedStyle(tr).backgroundColor), "rgba(0, 0, 0, 0)", "the row tinted")
      assert.equal(await down.locator("[data-col=name]").innerText(), "Frankfurt", "its name alone in its cell")
      const up = rowOf(page, "Amsterdam")
      assert.equal(await up.getAttribute("data-offline"), null)
      assert.equal(await up.locator("[data-col=ping] .line-through").count(), 0, "a server online strikes nothing")
      await down.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      await dialog.locator(".line-through").waitFor()
      await dialog.getByText("Last online").waitFor()
    } finally {
      await close()
    }
  })

  test("17. one Test that passes brings an offline server online at once: its dot, its row and its details, with no second press", async () => {
    daemon.set({ catalogue: auroraWithDown("l-fra") })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const row = rowOf(page, "Frankfurt")
      await row.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      await dialog.locator(".line-through").waitFor()
      await dialog.getByRole("button", { name: "Test", exact: true }).click()
      await dialog.getByText("222 ms", { exact: true }).waitFor()
      await dialog.locator(".line-through").waitFor({ state: "detached" })
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "detached" })
      assert.equal(await row.getAttribute("data-offline"), null, "the row online after one press")
      assert.notEqual(await row.locator("[data-col=status] [role=img]").getAttribute("aria-label"), "Offline")
    } finally {
      await close()
    }
  })

  test("Servers search and filters persist in the URL across reload without stealing focus, keep synced on sidebar re-click, and ignore bogus params", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const search = page.getByRole("textbox", { name: "Search servers" })
      await search.fill("frank")
      await until(async () => new URL(page.url()).searchParams.get("q") === "frank", "search written to URL")
      await until(async () => (await page.locator("tbody tr").count()) === 1, "filtered to Frankfurt")
      await rowOf(page, "Frankfurt").waitFor()
      await page.reload()
      await rowOf(page, "Frankfurt").waitFor()
      assert.equal(await page.getByRole("textbox", { name: "Search servers" }).inputValue(), "frank", "search survives reload")
      assert.notEqual(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Search servers", "restored search does not steal focus on arrival")
      await nav(page).getByRole("link", { name: /All servers/ }).click()
      await until(async () => new URL(page.url()).searchParams.get("q") === "frank", "clicking All servers keeps URL synced with mounted search")
      await page.goto(`${daemon.url}servers?status=bogus&source=nope&country=D,1A,NLD`)
      await rowOf(page, "Frankfurt").waitFor()
      assert.equal(await page.locator("[data-slot=filter-chip]").count(), 0, "bogus params add no chips")
      assert.ok((await page.locator("tbody tr").count()) >= 2, "bogus params keep all servers visible")
    } finally {
      await close()
    }
  })

  test("17. a fact is bare at rest and opens a card, its words, bars and server name take a hover ground without a solid underline, while Source links carry a solid underline without a hover ground", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const row = rowOf(page, "Frankfurt")
      await row.waitFor()
      const header = page.locator("thead").getByRole("button", { name: "Stability", exact: true })
      assert.equal(await header.evaluate((el) => getComputedStyle(el).textDecorationLine), "none", "the Stability header bare at rest")
      const groundOf = (el) => () => el.evaluate((e) => getComputedStyle(e).backgroundColor)
      const headerBefore = await groundOf(header)()
      await header.hover()
      await until(async () => (await groundOf(header)()) !== headerBefore, "the header's ground under the pointer")
      const bars = row.locator("[data-col=stability] button")
      const ground = groundOf(bars)
      const before = await ground()
      await bars.hover()
      await until(async () => (await ground()) !== before, "the bars' ground under the pointer")
      const name = row.getByRole("button", { name: "Frankfurt", exact: true })
      const line = () => name.evaluate((el) => getComputedStyle(el).textDecorationLine)
      const nameBefore = await groundOf(name)()
      await row.locator("[data-col=protocol]").hover()
      await page.waitForTimeout(200)
      assert.equal(await line(), "none", "no underline from elsewhere on its row")
      await name.hover()
      await until(async () => (await groundOf(name)()) !== nameBefore, "the name takes a hover ground under the pointer")
      assert.equal(await line(), "none", "popup/detail triggers never take a solid underline")
      const sourceLink = row.locator("td[data-col=source] a")
      const sourceWords = sourceLink.locator("span.underline")
      assert.equal(await sourceWords.evaluate((el) => getComputedStyle(el).textDecorationLine), "underline", "Source link carries a solid underline at rest")
      const sourceBefore = await groundOf(sourceLink)()
      await sourceLink.hover()
      await page.waitForTimeout(150)
      assert.equal(await groundOf(sourceLink)(), sourceBefore, "Source link takes no hover ground pill")
    } finally {
      await close()
    }
  })

  test("a server's row answers the pointer, online or offline, and its Test while it runs neither does nor opens the row's details", async () => {
    daemon.set({ catalogue: auroraWithDown("l-par") })
    const { page, close } = await open("servers", { width: 1280 })
    let release
    const released = new Promise((r) => { release = r })
    await page.route((url) => url.pathname.endsWith("/probe"), async (route) => { await released; await route.continue().catch(() => {}) })
    try {
      for (const name of ["Frankfurt", "Paris"]) {
        await rowOf(page, name).waitFor()
        const { rest, hovered } = await underPointer(page, rowOf(page, name), { position: { x: 4, y: 4 } })
        assert.notEqual(hovered, rest, name)
      }
      const probe = rowOf(page, "Paris").getByRole("button", { name: "Test Paris", exact: true })
      const idle = await underPointer(page, probe)
      assert.notEqual(idle.hovered, idle.rest, "Test at rest")
      await probe.click()
      await until(async () => (await probe.getAttribute("aria-disabled")) === "true", "the Test out")
      const busy = await underPointer(page, probe)
      assert.equal(busy.hovered, busy.rest, "a running Test")
      await probe.click({ force: true })
      await page.waitForTimeout(200)
      assert.equal(await page.getByRole("dialog").count(), 0, "its press stays its own")
    } finally {
      release()
      await close()
    }
  })

  for (const from of ["its name", "its row"]) {
    test(`17. a server's details opened from ${from} and closed by Esc or × give the keys back to the row's name`, async () => {
      const { page, close } = await open("servers", { width: 1280 })
      try {
        const name = rowOf(page, "Frankfurt").getByRole("button", { name: "Frankfurt", exact: true })
        const dialog = page.getByRole("dialog", { name: "Frankfurt" })
        for (const shut of ["Escape", "×"]) {
          if (from === "its name") await name.click()
          else await rowOf(page, "Frankfurt").locator("[data-col=protocol]").click()
          await dialog.getByText("Ping p50 / p95").waitFor()
          if (shut === "Escape") await page.keyboard.press("Escape")
          else await dialog.getByRole("button", { name: "Close" }).click()
          await dialog.waitFor({ state: "detached" })
          await until(() => name.evaluate((el) => el === document.activeElement), `the keys on Frankfurt's name after ${shut}`)
          await page.waitForTimeout(250)
          assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, `closing by ${shut} does not pop the server's card`)
        }
      } finally {
        await close()
      }
    })
  }

  test("17. Test pressed by the keys in the details keeps them while it runs and once it answers, never dropping them to the page", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    let release
    const released = new Promise((r) => { release = r })
    await page.route((url) => url.pathname.endsWith("/probe"), async (route) => { await released; await route.continue().catch(() => {}) })
    try {
      await rowOf(page, "Frankfurt").getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      const test = dialog.getByRole("button", { name: "Test", exact: true })
      await test.focus()
      await page.keyboard.press("Enter")
      await dialog.getByRole("status", { name: "Testing" }).waitFor()
      assert.equal(await test.getAttribute("aria-disabled"), "true", "it takes no press while it runs")
      assert.ok(await test.evaluate((el) => el === document.activeElement), "the keys stay on Test while it runs")
      await page.keyboard.press("Enter")
      release()
      await dialog.getByText("222 ms", { exact: true }).waitFor()
      assert.ok(await test.evaluate((el) => el === document.activeElement), "and once it answers")
      assert.equal(requests("POST", "api/servers/l-fra/probe").length, 1, "the Enter while it ran pressed nothing")
    } finally {
      await close()
    }
  })
})

describe("the Servers table's rest cues, tap areas and keys", () => {
  const size = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })

  test("17. a server's name has no underline at rest or on hover, goes to the ink under the pointer on its row, and to the rounded hover ground on itself", async () => {
    const { page, close } = await open("servers", { theme: "light" })
    try {
      const name = rowOf(page, "Paris").locator("[data-slot=server-name]")
      await name.waitFor()
      const drawn = () => name.evaluate((el) => {
        const s = getComputedStyle(el)
        return { line: s.textDecorationLine, color: s.color, ground: s.backgroundColor }
      })
      const rest = await drawn()
      assert.equal(rest.line, "none", "no underline at rest")
      await rowOf(page, "Paris").locator("td").last().hover()
      await page.waitForTimeout(300)
      const onRow = await drawn()
      assert.equal(onRow.line, "none", "none on the row's hover")
      await name.hover()
      await until(async () => (await drawn()).ground !== onRow.ground, "the name's own hover takes the rounded hover ground")
      await page.waitForTimeout(300)
      const onName = await drawn()
      assert.equal(onName.line, "none", "no solid underline on popup/detail trigger")
      assert.equal(onName.color, onRow.color, "in the ink, not the primary")
    } finally {
      await close()
    }
  })

  test("17. from 640 px a narrow column's header button keeps its icon and its filter mark 2px or more in from its edges, and stays inside its column, on All servers and on a group's tab", async () => {
    for (const path of ["servers", "groups/all-aurora"]) {
      for (const width of [640, 1280]) {
        const { page, close } = await open(path, { width })
        try {
          await rowOf(page, "Paris").waitFor()
          assert.equal(await page.locator("[data-filter-add] svg.lucide-list-filter").count(), 1, path)
          const headers = await page.locator("thead th").evaluateAll((ths) => ths.flatMap((th) => {
            const button = [...th.querySelectorAll("button")].find((b) => b.offsetWidth > 0 && b.querySelectorAll("svg").length === 2)
            if (!button) return []
            const [b, column] = [button.getBoundingClientRect(), th.getBoundingClientRect()]
            const marks = [...button.querySelectorAll("svg")].map((svg) => svg.getBoundingClientRect())
            return [{ label: button.ariaLabel, left: marks[0].left - b.left, right: b.right - marks[1].right, inside: b.left >= column.left - 0.5 && b.right <= column.right + 0.5 }]
          }))
          assert.ok(headers.length >= 2, `${path} at ${width} px: the narrow columns' headers`)
          for (const h of headers) assert.ok(h.left >= 2 && h.right >= 2 && h.inside, `${path} at ${width} px: ${JSON.stringify(h)}`)
        } finally {
          await close()
        }
      }
    }
  })

  test("17. at 360 px the narrow columns' headers are their icons, Filter opening their filters; from 640 px the headers are compact 26 by 28px buttons, the icon and the filter mark, inside their cells", async () => {
    daemon.set({ catalogue: auroraWithDown("l-fra") })
    for (const width of [360, 1280]) {
      const { page, close } = await open("servers", { width })
      try {
        await rowOf(page, "Paris").waitFor()
        for (const column of ["Status", "Country"]) {
          const header = page.locator("thead").getByRole("button", { name: `Filter servers by ${column}`, exact: true })
          const cell = page.locator("thead th").filter({ has: page.getByLabel(`Filter servers by ${column}`, { exact: true }) })
          assert.equal(await header.isVisible(), width >= 640, `${width} px: ${column}'s header ${width >= 640 ? "is" : "is not"} a button`)
          assert.equal(await cell.locator("[data-slot=header-mark]").isVisible(), width < 640, `${width} px: ${column}'s icon in its place`)
          if (width >= 640) {
            assert.deepEqual(await size(header), [26, 28], `${column}'s header button`)
            assert.equal(await header.locator("svg.lucide-list-filter").count(), 1, `${column}'s header has the filter mark every filter header has`)
            assert.equal(await cell.evaluate((th) => th.scrollWidth <= th.clientWidth), true, `${column}'s button inside its cell`)
          }
        }
        const mark = rowOf(page, "Paris").locator("td[data-col=stability] button")
        if (width >= 640) {
          assert.deepEqual(await size(rowOf(page, "Paris").getByRole("button", { name: "Test Paris", exact: true })), [28, 28], "Test is a 28px icon button")
          assert.equal(await mark.evaluate((el) => getComputedStyle(el).borderTopStyle), "solid", "Stability's mark is a bordered pill at rest")
        }
      } finally {
        await close()
      }
    }
  })

  test("17. every filter header draws the filter mark and no chevron, at rest and while set, and opens its filter, which filters the rows", async () => {
    for (const [path, columns] of [["servers", ["Status", "Country", "Name", "Source", "Protocol"]], ["groups/all-aurora", ["Selection"]]]) {
      const { page, close } = await open(path, { width: 1280 })
      try {
        await rowOf(page, "Paris").waitFor()
        for (const column of columns) {
          const header = page.locator("thead").getByRole("button", { name: `Filter servers by ${column}`, exact: true })
          assert.deepEqual([await header.locator("svg.lucide-list-filter").count(), await header.locator("svg.lucide-chevron-down").count()], [1, 0], `${path}: ${column} at rest`)
        }
        const country = page.locator("thead").getByRole("button", { name: "Filter servers by Country", exact: true })
        if (path === "servers") {
          const before = await page.locator("tbody tr").count()
          await country.click()
          await page.getByRole("dialog").getByRole("option", { name: /^France/ }).click()
          await page.keyboard.press("Escape")
          await until(async () => (await page.locator("tbody tr").count()) < before, "the filter filters the rows")
          assert.equal(await country.getAttribute("data-active"), "true")
          assert.deepEqual([await country.locator("svg.lucide-list-filter").count(), await country.locator("svg.lucide-chevron-down").count()], [1, 0], "Country while set")
        }
      } finally {
        await close()
      }
    }
  })

  test("17. the first column's header, a filter button or its phone icon, stands cleanly inside its cell from the table's edge, on All servers and on a group's tab, at every width", async () => {
    for (const [path, column] of [["servers", "Status"], ["groups/all-aurora", "Selection"]]) {
      for (const width of [360, 1280]) {
        const { page, close } = await open(path, { width })
        try {
          await rowOf(page, "Paris").waitFor()
          const inset = await page.locator("thead th").first().evaluate((th) => {
            const table = th.closest("table").getBoundingClientRect()
            const drawn = [...th.querySelectorAll("button, [data-slot=header-mark]")].find((el) => el.offsetWidth > 0)
            return { label: drawn?.getAttribute("aria-label") ?? drawn?.dataset.slot, left: Math.round(drawn.getBoundingClientRect().left - table.left), inside: drawn.getBoundingClientRect().right <= th.getBoundingClientRect().right + 0.5 }
          })
          assert.ok(inset.left >= 2 && inset.inside, `${path} at ${width} px: ${column}'s ${inset.label} ${inset.left}px in, inside its cell`)
        } finally {
          await close()
        }
      }
    }
  })

  test("17. from 640 px every filter button in the table's header row is 28px tall, Name, Source and Protocol as Status and Country", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await rowOf(page, "Paris").waitFor()
      const heights = await page.locator("thead button").evaluateAll((buttons) => buttons.map((b) => [b.getAttribute("aria-label") ?? b.textContent, Math.round(b.getBoundingClientRect().height)]))
      for (const column of ["Status", "Country", "Name", "Source", "Protocol"]) assert.ok(heights.some(([name]) => name === `Filter servers by ${column}`), `${column}'s header`)
      assert.deepEqual(heights.filter(([, h]) => h !== 28), [], "one height")
    } finally {
      await close()
    }
  })

  test("17. at 360 px every tab of the filter popover fits it, and neither it nor the page scrolls sideways", async () => {
    const { page, close } = await open("servers", { width: 360, height: 800 })
    try {
      await rowOf(page, "Paris").waitFor()
      await page.getByRole("button", { name: "Filter", exact: true }).click()
      const dialog = page.getByRole("dialog")
      for (const tab of ["Status", "Country", "Name", "Source", "Protocol"]) {
        await dialog.getByRole("tab", { name: tab, exact: true }).click()
        await dialog.evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)))
        assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true, `${tab}: no sideways scroll`)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360, `${tab}: the page neither`)
      }
    } finally {
      await close()
    }
  })

  test("17. a Save as group that takes no press is a disabled primary button without redundant toolbar 'No servers match' text", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await rowOf(page, "Amsterdam").waitFor()
      await openFilter(page, "Country")
      await page.getByRole("dialog").getByRole("option", { name: /Japan/ }).click()
      await page.keyboard.press("Escape")
      const saveAs = page.getByRole("button", { name: "Save as group", exact: true })
      await until(async () => saveAs.isDisabled(), "Save as group takes no press")
      const drawn = await saveAs.evaluate(async (el) => {
        await Promise.allSettled(el.getAnimations().map((a) => a.finished))
        const c = getComputedStyle(el)
        const box = el.getBoundingClientRect()
        const under = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
        return { border: c.borderTopStyle, variant: el.dataset.variant, title: under?.closest("[title]")?.getAttribute("title") ?? null }
      })
      assert.deepEqual(drawn, { border: "solid", variant: "default", title: null })
      assert.equal(await page.getByText("No servers match", { exact: true }).count(), 1, "shown once in the centered table empty state, not duplicated in the toolbar")
    } finally {
      await close()
    }
  })

  test("17. Used by shows a compact exit count across desktop widths and opens the CarryGroups popover naming each client cleanly", async () => {
    owners()
    const direct = (id, name) => [id, slotView(id, 3, { name, exit: { kind: "server", server: "l-ams" } })]
    daemon.set({ slots: new Map([direct("eu", "Home"), direct("home", "Apple TV"), direct("lab", "Lab")]) })
    for (const width of [900, 1024, 1100, 1280]) {
      const { page, close } = await open("servers", { width })
      try {
        const more = rowOf(page, "Amsterdam").locator("td[data-col=usedBy] [data-slot=used-by-more]")
        await more.waitFor()
        assert.equal(await shownWords(more), "3", `${width} px: compact exit count`)
        await more.click()
        const popover = page.getByRole("dialog", { name: "Used by 3 exits" })
        await popover.waitFor()
        assert.deepEqual(await popover.locator("a").evaluateAll((as) => as.map((a) => a.title)), ["Home", "Apple TV", "Lab"], `${width} px: popover lists every client`)
        await page.keyboard.press("Escape")
      } finally {
        await close()
      }
    }
  })

  test("17. a Test pressed with the daemon out of reach spins in the gauge's place at once, in the row and in the details", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const row = rowOf(page, "Frankfurt")
      await row.waitFor()
      await page.route("**/api/**", (route) => route.abort())
      const gauge = row.getByRole("button", { name: "Test Frankfurt", exact: true })
      await gauge.click()
      assert.equal(await gauge.locator("[data-slot=spinner]").count(), 1, "the row's gauge spins")
      assert.equal(await row.getByRole("status", { name: "Testing" }).count(), 1, "and says it")
      await row.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      const test = dialog.getByRole("button", { name: "Test", exact: true })
      assert.equal(await test.locator("[data-slot=spinner]").count(), 1, "the details' Test spins with the row's")
      assert.equal(await test.getAttribute("aria-disabled"), "true", "and takes no press")
      assert.equal(await test.evaluate((el) => getComputedStyle(el).opacity), "1", "at full strength")
    } finally {
      await close()
    }
  })

  test("17. an empty table's Clear gives the keys to what brings its rows back, Search or Filter, never to the page", async () => {
    daemon.set({ catalogue: auroraWithDown("l-fra") })
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Paris").waitFor()
      const clear = (label) => page.locator("[data-slot=table-line]").getByRole("button", { name: label, exact: true })
      const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent.trim())
      await page.getByRole("textbox", { name: "Search servers" }).click()
      await page.keyboard.type("zzzz")
      await clear("Clear search").click()
      await rowOf(page, "Paris").waitFor()
      assert.equal(await focused(), "Search servers", "Clear search gives the keys to Search")
      const dialog = await openFilter(page, "Status")
      await dialog.getByRole("checkbox", { name: /Unchecked/ }).click()
      await page.keyboard.press("Escape")
      await clear("Clear filters").click()
      await rowOf(page, "Paris").waitFor()
      assert.equal(await focused(), "Filter", "Clear filters gives the keys to Filter")
    } finally {
      await close()
    }
  })

  test("on a coarse pointer, a joined filter chip's right edge resolves to the chip, not its Remove ×", async () => {
    const { page, close } = await open("servers", { width: 390, height: 844, touch: true })
    try {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
      await rowOf(page, "Frankfurt").waitFor()
      const dialog = await openFilter(page, "Country")
      await dialog.getByRole("option", { name: /Germany/ }).click()
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "detached" })
      const edit = page.getByRole("button", { name: "Edit Country filter" })
      await edit.waitFor()
      const hits = await page.evaluate(() => {
        const e = document.querySelector('button[aria-label="Edit Country filter"]')
        const r = document.querySelector('button[aria-label="Remove Country filter"]')
        const eb = e.getBoundingClientRect()
        const rb = r.getBoundingClientRect()
        const onEdit = document.elementFromPoint(eb.right - 2, (eb.top + eb.bottom) / 2)
        const onRemove = document.elementFromPoint((rb.left + rb.right) / 2, (rb.top + rb.bottom) / 2)
        return { editOk: Boolean(onEdit && e.contains(onEdit)), removeOk: Boolean(onRemove && r.contains(onRemove)) }
      })
      assert.deepEqual(hits, { editOk: true, removeOk: true }, "Remove × does not steal the filter chip's right edge on coarse pointer")
    } finally {
      await close()
    }
  })
})

describe("Used by in a server's row", () => {
  const cellOf = (page, name) => rowOf(page, name).locator("td[data-col=usedBy]")

  test("17. at 1280 px a single exit shows a compact 1 ⌄ trigger keeping a single ~41px row height and opens CarryGroups with >= 24px links", async () => {
    const empty = { not: false, values: [] }
    const members = { sources: empty, countries: empty, protocols: empty, include: "", exclude: "", box: null }
    daemon.set({
      groups: new Map([["fast", { ...groupView("fast", 1, { name: "Fast EU", members }), resolved: ["l-ams"], order: ["l-ams"], firstChoice: "l-ams" }]]),
      slots: new Map([["eu", slotView("eu", 3, { name: "Streaming", exit: { kind: "group", group: "fast" } })]]),
    })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const more = cellOf(page, "Amsterdam").locator("[data-slot=used-by-more]")
      await more.waitFor()
      assert.equal(await shownWords(more), "1")
      const height = (await rowOf(page, "Amsterdam").boundingBox()).height
      assert.ok(height <= 46, `single-exit row stays compact at ${height}px`)
      await more.click()
      const popover = page.getByRole("dialog", { name: "Used by 1 exit" })
      await popover.getByRole("link", { name: "Fast EU" }).waitFor()
      const heights = await popover.locator("a").evaluateAll((links) => links.map((a) => a.offsetHeight))
      assert.ok(heights.every((h) => h >= 24), `every link keeps >= 24px target height: ${heights}`)
    } finally {
      await close()
    }
  })

  test("17. at 1280 px two clients on one server keep a single compact row with its 2 ⌄ trigger whole inside the cell", async () => {
    const at = (id, name) => [id, slotView(id, 3, { name, exit: { kind: "server", server: "l-ams" } })]
    daemon.set({ slots: new Map([at("tv", "Apple TV"), at("lr", "Living room television")]) })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const more = cellOf(page, "Amsterdam").locator("[data-slot=used-by-more]")
      await more.waitFor()
      const fit = await more.evaluate((button) => {
        const td = button.closest("td").getBoundingClientRect()
        const chevron = button.querySelector("svg.lucide-chevron-down").getBoundingClientRect()
        return { chevron: [chevron.left, chevron.right], td: [td.left, td.right], text: button.innerText.trim(), label: button.getAttribute("aria-label") }
      })
      const said = JSON.stringify(fit)
      assert.ok(fit.chevron[0] >= fit.td[0] && fit.chevron[1] <= fit.td[1], `the chevron inside its cell: ${said}`)
      assert.equal(fit.text, "2")
      assert.ok(fit.label.startsWith("2 exits:") && fit.label.includes("Apple TV") && fit.label.includes("Living room television"), `accessible label names count and exits: ${said}`)
    } finally {
      await close()
    }
  })
})

describe("Used by under a pool's heading", () => {
  const usage = (page) => page.locator("main [data-slot=used-by]")
  const usedBy = (page) => shownWords(usage(page))
  /** Whatever under the heading a press could act on, other than a link to where a route is set: the daemon picks a pool's server. */
  const controls = (page) => usage(page).locator("button, [role=combobox]")

  test("17. a group's heading has Used by, every client on it, each leading to the board, and no switch of its servers", async () => {
    owners()
    const { page, close } = await open("groups/all-aurora")
    try {
      await usage(page).waitFor()
      assert.equal(await usedBy(page), "Used by EU · Home")
      assert.equal(await usage(page).getByRole("link", { name: "EU" }).getAttribute("href"), BASE.replace(/\/$/, ""), "a client leads to the board")
      assert.equal(await controls(page).count(), 0, "read-only")
    } finally {
      await close()
    }
  })

  test("17. Used by names a client that reverts to the group, and a route with a rule on it, each with the way to it", async () => {
    owners()
    const eu = daemon.slot("eu")
    const home = daemon.slot("home")
    const rules = [{ id: "r1", inline: ["domain:video.example"], refs: [], exit: { kind: "group", group: AURORA } }]
    daemon.set({
      routes: new Map([["sr-tv", { id: "sr-tv", revision: 1, name: "Living Room", default: { kind: "direct" }, rules }]]),
      slots: new Map([["eu", { ...eu, exit: { kind: "direct" }, status: "direct", revert: { exit: { kind: "group", group: AURORA }, at: new Date(Date.now() + 3 * 3600e3).toISOString() } }], ["home", { ...home, exit: { kind: "direct" }, status: "direct" }]]),
    })
    const { page, close } = await open("groups/all-aurora")
    try {
      await usage(page).waitFor()
      assert.equal(await usedBy(page), "Used by EU (reverts) · Living Room")
      assert.equal(await usage(page).getByRole("link", { name: "Living Room" }).getAttribute("href"), `${BASE}routes/sr-tv`)
      assert.equal(await controls(page).count(), 0, "read-only")
    } finally {
      await close()
    }
  })

  test("17. All servers heads its table with Used by while a client is on it, and with nothing while none is", async () => {
    const { page, close } = await open("servers")
    try {
      await page.locator("tbody tr").first().waitFor()
      assert.equal(await usage(page).count(), 0, "nothing on All servers while no route takes it")
      daemon.changeSlot("eu", { exit: { kind: "all" } })
      await usage(page).waitFor()
      assert.equal(await usedBy(page), "Used by EU")
      const [heading, table] = await Promise.all([usage(page).boundingBox(), page.locator("table").first().boundingBox()])
      assert.ok(heading.y + heading.height <= table.y, "above the table")
      assert.equal(await controls(page).count(), 0, "read-only")
    } finally {
      await close()
    }
  })
})

describe("a pasted source's servers one at a time", () => {
  const A = "trojan://pw-a@a.example.net:443?sni=a.example.net#Alpha"
  const B = "trojan://pw-b@b.example.net:443?sni=b.example.net#Bravo"
  const paste = () => daemon.pasteSource("mine", "Mine", `${A}\n${B}`)
  const details = (page, name) => page.getByRole("dialog", { name, exact: true })
  const editor = (page) => page.getByRole("dialog", { name: "Edit server" })
  const openEditor = async (page, name) => {
    await rowOf(page, name).getByRole("button", { name: `Edit ${name}`, exact: true }).click()
    await editor(page).getByRole("textbox", { name: "Server" }).waitFor()
  }

  test("17. Add pastes a link, then an Xray outbound, beside the servers the source has, which keep their ids", async () => {
    const [alpha, bravo] = paste()
    const { page, close } = await open("sources/mine")
    try {
      await rowOf(page, "Alpha").waitFor()
      const dialog = page.getByRole("dialog", { name: "Add servers" })
      const field = dialog.getByRole("textbox", { name: "Servers" })
      const add = async (text) => {
        await page.locator("#main-content").getByRole("button", { name: "Add", exact: true }).click()
        await field.fill(text)
        await dialog.getByRole("button", { name: "Add", exact: true }).click()
      }
      await add(A)
      await until(async () => (await field.getAttribute("aria-invalid")) === "true", "a server the source has is refused under the field")
      assert.equal(await page.locator(`[id="${await field.getAttribute("aria-describedby")}"]`).innerText(), "Already in this source")
      await field.fill("trojan://pw-c@c.example.net:443?sni=c.example.net#Charlie")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await dialog.waitFor({ state: "detached" })
      await rowOf(page, "Charlie").waitFor()
      await add(JSON.stringify({ tag: "Delta", protocol: "trojan", settings: { servers: [{ address: "d.example.net", port: 443, password: "pw-d" }] } }))
      await dialog.waitFor({ state: "detached" })
      await rowOf(page, "Delta").waitFor()
      const posts = requests("POST", "api/sources/mine/servers")
      assert.ok(posts.every((r) => r.ifMatch !== null && r.idempotencyKey !== null), "each add names the revision it is over, under its key")
      assert.deepEqual(daemon.source("mine").resolved.toSorted(), [alpha, bravo, ...daemon.catalogue().filter((l) => ["Charlie", "Delta"].includes(l.label)).map((l) => l.id)].toSorted(),
        "the servers it had keep their ids")
    } finally {
      await close()
    }
  })

  test("17. removing a pasted source's last server leaves No servers, whose block offers Add", async () => {
    daemon.pasteSource("mine", "Mine", A)
    const [only] = daemon.source("mine").resolved
    const { page, close } = await open("sources/mine")
    try {
      await openEditor(page, "Alpha")
      await editor(page).getByRole("button", { name: "Remove Alpha", exact: true }).click()
      await page.getByRole("alertdialog").getByRole("button", { name: "Remove", exact: true }).click()
      await editor(page).waitFor({ state: "detached" })
      assert.equal(daemon.catalogue().find((l) => l.id === only).presence, "tombstone")
      await page.locator("main [data-slot=empty]").getByRole("button", { name: "Add", exact: true }).click()
      await page.getByRole("dialog", { name: "Add servers" }).waitFor()
    } finally {
      await close()
    }
  })

  test("All servers offers Add source where no source holds a server, as where there is no source", async () => {
    for (const [empty, words] of [[(d) => d.updateServers([]), "No servers"], [(d) => d.set({ sources: new Map(), groups: new Map(), slots: new Map(), catalogue: [] }), "No sources"]]) {
      empty(daemon)
      const { page, close } = await open("servers")
      try {
        const block = page.locator("main [data-slot=empty]")
        await block.getByText(words, { exact: true }).waitFor()
        await block.getByRole("button", { name: "Add source", exact: true }).click()
        await page.getByRole("dialog", { name: "Add source" }).waitFor()
      } finally {
        await close()
      }
    }
  })

  test("a pasted server's Edit holds the keys itself while its text is read, no card open, and gives them to the text", async () => {
    const [alpha] = paste()
    daemon.set({ readDelay: { [`api/sources/mine/servers/${alpha}/text`]: 600 } })
    const { page, close } = await open("sources/mine")
    try {
      await rowOf(page, "Alpha").getByRole("button", { name: "Edit Alpha", exact: true }).click()
      await editor(page).getByRole("status", { name: "Loading server…" }).waitFor()
      assert.ok(await editor(page).evaluate((el) => el === document.activeElement), "the dialog has the keys, not Remove")
      const field = editor(page).getByRole("textbox", { name: "Server" })
      await field.waitFor()
      await until(() => field.evaluate((el) => el === document.activeElement), "the text has them once it is read")
      assert.equal(await page.getByRole("tooltip").count(), 0)
    } finally {
      await close()
    }
  })

  test("17. a pasted server's Edit reads its text, saves an edit under its own id, and refuses two servers for one", async () => {
    const [alpha] = paste()
    const { page, close } = await open("sources/mine")
    try {
      await openEditor(page, "Alpha")
      const field = editor(page).getByRole("textbox", { name: "Server" })
      assert.equal(await field.inputValue(), A, "the server's own text")
      const save = editor(page).getByRole("button", { name: "Save", exact: true })
      assert.equal(await save.isDisabled(), true, "nothing to save while it is as read")
      await field.fill(`${A}\ntrojan://pw-z@z.example.net:443#Zulu`)
      await save.click()
      await until(async () => (await field.getAttribute("aria-invalid")) === "true", "two servers are refused under the field")
      assert.equal(await page.locator(`[id="${await field.getAttribute("aria-describedby")}"]`).innerText(), "Enter one server at a time")
      const edited = "trojan://pw-a@a.example.net:8443?sni=a.example.net#Alpha%20Prime"
      await field.fill(edited)
      await save.click()
      await editor(page).waitFor({ state: "detached" })
      const put = requests("PUT", `api/sources/mine/servers/${alpha}`).at(-1)
      assert.deepEqual(JSON.parse(put.body), { text: edited })
      assert.equal(daemon.catalogue().find((l) => l.id === alpha).label, "Alpha Prime", "the same server, edited")
      await rowOf(page, "Alpha Prime").waitFor()
      const pencil = rowOf(page, "Alpha Prime").getByRole("button", { name: "Edit Alpha Prime", exact: true })
      await until(() => pencil.evaluate((el) => el === document.activeElement), "the keys back on its row's Edit")
    } finally {
      await close()
    }
  })

  test("17. Remove asks first, is refused while a client is on the server, and once removed closes the editor, its row gone", async () => {
    const [alpha] = paste()
    daemon.changeSlot("eu", { exit: { kind: "server", server: alpha } })
    const { page, close } = await open("sources/mine")
    try {
      await openEditor(page, "Alpha")
      await editor(page).getByRole("button", { name: "Remove Alpha", exact: true }).click()
      const ask = page.getByRole("alertdialog")
      await ask.getByText("Remove Alpha?").waitFor()
      assert.equal(requests("DELETE", `api/sources/mine/servers/${alpha}`).length, 0, "nothing goes before the ask is answered")
      assert.equal(await ask.getByText("Its link and credentials go from Mine. Directly used by:", { exact: true }).count(), 1, "the ask says who uses it")
      assert.deepEqual(await ask.locator("[data-slot=use-run] a").evaluateAll((as) => as.map((a) => a.title)), ["EU"], "and links them")
      await ask.getByRole("button", { name: "Remove", exact: true }).click()
      await ask.getByText("In use", { exact: true }).waitFor()
      assert.equal(daemon.catalogue().find((l) => l.id === alpha).presence, "present", "refused, it stays")
      await ask.getByRole("button", { name: "Cancel", exact: true }).click()
      await ask.waitFor({ state: "detached" })
      assert.ok(await editor(page).getByRole("button", { name: "Remove Alpha", exact: true }).evaluate((el) => el === document.activeElement), "Cancel gives the keys back to Remove")
      await editor(page).getByRole("button", { name: "Remove Alpha", exact: true }).click()
      await ask.getByText("Remove Alpha?").waitFor()
      assert.equal(await ask.getByText("In use", { exact: true }).count(), 0, "a new ask says nothing of the last one's refusal")
      daemon.changeSlot("eu", { exit: { kind: "direct" } })
      await ask.getByRole("button", { name: "Remove", exact: true }).click()
      await editor(page).waitFor({ state: "detached" })
      await rowOf(page, "Alpha").waitFor({ state: "detached" })
      assert.equal(daemon.catalogue().find((l) => l.id === alpha).presence, "tombstone")
      assert.ok(requests("DELETE", `api/sources/mine/servers/${alpha}`).every((r) => r.ifMatch !== null), "each remove names the revision it is over")
    } finally {
      await close()
    }
  })

  test("17. leaving the page with a pasted server's Edit or Add servers unsaved asks first: Keep editing stays with the typing, Discard leaves", async () => {
    paste()
    const { page, close } = await open("sources/aurora")
    try {
      await nav(page).getByRole("link", { name: /Mine/ }).click()
      await page.waitForURL(/\/sources\/mine$/)
      await openEditor(page, "Alpha")
      const field = editor(page).getByRole("textbox", { name: "Server" })
      const typed = "trojan://pw-a@a.example.net:8443?sni=a.example.net#Alpha"
      await field.fill(typed)
      const ask = page.getByRole("alertdialog", { name: "Discard changes?" })
      await page.goBack()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.equal(new URL(page.url()).pathname, BASE + "sources/mine", "Keep editing stays")
      assert.equal(await field.inputValue(), typed, "with the typing")
      await page.goBack()
      await ask.getByRole("button", { name: "Discard", exact: true }).click()
      await page.waitForURL(/\/sources\/aurora$/)
      assert.equal(requests("PUT", "api/sources/mine/servers/" + daemon.source("mine").resolved[0]).length, 0, "nothing of it was saved")
      await nav(page).getByRole("link", { name: /Mine/ }).click()
      await page.locator("#main-content").getByRole("button", { name: "Add", exact: true }).click()
      await page.getByRole("dialog", { name: "Add servers" }).getByRole("textbox", { name: "Servers" }).fill("trojan://pw-c@c.example.net:443?sni=c.example.net#Charlie")
      await page.goBack()
      await ask.waitFor()
      await ask.getByRole("button", { name: "Discard", exact: true }).click()
      await page.waitForURL(/\/sources\/aurora$/)
    } finally {
      await close()
    }
  })

  test("17. a subscription's server has no Edit, and a server's details hold none", async () => {
    paste()
    const { page, close } = await open("sources/aurora")
    try {
      await rowOf(page, "Paris").waitFor()
      assert.equal(await page.getByRole("button", { name: /^Edit Paris/ }).count(), 0, "no Edit on its row")
      assert.equal(await page.locator("thead").getByText("Edit", { exact: true }).count(), 0, "nor its column")
      await rowOf(page, "Paris").getByRole("button", { name: "Paris", exact: true }).click()
      await details(page, "Paris").getByRole("button", { name: "Test" }).waitFor()
      assert.equal(await details(page, "Paris").getByRole("button", { name: /Edit/ }).count(), 0)
      assert.equal(await page.locator("#main-content").getByRole("button", { name: "Add", exact: true }).count(), 0, "nor Add")
      await page.keyboard.press("Escape")
      await nav(page).getByRole("link", { name: /Mine/ }).click()
      await rowOf(page, "Alpha").getByRole("button", { name: "Alpha", exact: true }).click()
      await details(page, "Alpha").getByRole("button", { name: "Test" }).waitFor()
      assert.equal(await details(page, "Alpha").getByRole("button", { name: /Edit/ }).count(), 0, "a pasted server's details are its diagnostics and Test alone")
    } finally {
      await close()
    }
  })

  test("UsedByCell accessible names include visible text for rule, pool, and +N summaries (WCAG 2.5.3)", async () => {
    const wcagNorm = (s) => s.replace(/[\u2000-\u206F\u2E00-\u2E7F\\'!"#$%&()*+,\-./:;<=>?@[\]^_`{|}~]/g, "").replace(/\s+/g, " ").trim().toLowerCase()
    const exits = Array.from({ length: 5 }, (_, i) => (i === 4 ? { kind: "server", server: "l-fra" } : { kind: "direct" }))
    const lib = library([], [routeOf("home", "Home", { kind: "direct" }, exits.map((exit, i) => routeRule(`r${i + 1}`, exit, { inline: [`d${i + 1}.example`] })))])
    const tv = slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "home" }, rules: exits.map((exit, i) => ruleView(`r${i + 1}`, exit)) }, lib.routes)
    const poolSlot = (id, name, serverId) => ({
      ...slotView(id, 2, { name, exit: { kind: "group", group: AURORA } }),
      server: serverId, appliedServer: serverId,
      runtime: { ...slotView(id, 2, { name, exit: { kind: "group", group: AURORA } }).runtime, applied: { kind: "up", server: serverId } },
    })
    const directSlot = (id, name, serverId) => slotView(id, 2, { name, exit: { kind: "server", server: serverId } })
    daemon.set({
      ...lib,
      slots: new Map([
        ["tv", tv],
        ["eu", poolSlot("eu", "EU", "l-ams")],
        ["lab", poolSlot("lab", "Lab", "l-ams")],
        ["s1", directSlot("s1", "NL only", "l-par")],
        ["s2", directSlot("s2", "Work", "l-par")],
        ["s3", directSlot("s3", "Backup", "l-par")],
      ]),
    })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      for (const [serverLabel, wantShown] of [
        ["Frankfurt", ["1"]],
        ["Amsterdam", ["1"]],
        ["Paris", ["3"]],
      ]) {
        const presses = rowOf(page, serverLabel).locator("td[data-col=usedBy]").locator("a, button")
        await presses.first().waitFor()
        /* A button's names are words apart, their dots drawn and not heard. */
        const named = await presses.evaluateAll((els) => els.map((el) => {
          const items = [...el.querySelectorAll("[data-inline-item]")]
          const words = items.length > 0 ? items.map((item) => item.textContent).join(" ") : el.textContent
          return { shown: words.replace(/\s+/g, " ").trim(), name: el.getAttribute("aria-label") ?? el.textContent }
        }))
        assert.deepEqual(named.map((n) => n.shown), wantShown, `${serverLabel} visible text`)
        for (const { shown, name } of named) assert.ok(wcagNorm(name).includes(wcagNorm(shown)), `${serverLabel}: "${name}" must include visible "${shown}"`)
      }
    } finally {
      await close()
    }
  })

  test("ServerDetails without a Test button focuses Close instead of Country and pops no tooltip over Health", async () => {
    daemon.set({
      catalogue: daemon.catalogue().map((l) => (
        l.id === "l-fra" ? { ...l, presence: "missing", missingSince: new Date(Date.now() - 3600e3).toISOString() }
          : l.id === "l-par" ? { ...l, supported: false }
            : l
      )),
      groups: new Map(daemon.groups().map((g) => [g.id, { ...g, members: { ...g.members, box: "ticked" }, ticked: [...new Set([...g.ticked, "l-fra"])] }])),
    })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      for (const [label, country] of [["Frankfurt", "Germany"], ["Paris", "France"]]) {
        await rowOf(page, label).getByRole("button", { name: label, exact: true }).click()
        const dialog = details(page, label)
        await dialog.waitFor()
        assert.equal(await dialog.getByRole("button", { name: /^Test/ }).count(), 0, `${label}: no Test button`)
        const active = await page.evaluate(() => ({
          slot: document.activeElement?.getAttribute("data-slot"),
          label: document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim(),
        }))
        assert.equal(active.slot, "dialog-close", `${label}: opening details without Test focuses Close, not ${active.label}`)
        assert.equal(await page.locator("[role=tooltip]").count(), 0, `${label}: no Country tooltip pops over Health on open`)
        // Keyboard users can still Tab through the header status (when focusable), Source link, and Country Fact.
        await page.keyboard.press("Tab")
        if (await page.evaluate(() => document.activeElement?.getAttribute("aria-label")?.startsWith("Unsupported:") || document.activeElement?.getAttribute("aria-label")?.startsWith("Missing:"))) {
          await page.keyboard.press("Tab")
        }
        assert.match(await page.evaluate(() => document.activeElement?.getAttribute("href") ?? ""), /\/sources\//, `${label}: Tab reaches its Source's link`)
        await page.keyboard.press("Tab")
        const countryBtn = dialog.getByRole("button", { name: new RegExp(`^${country}:`) })
        assert.equal(await countryBtn.evaluate((el) => document.activeElement === el), true, `${label}: Tab reaches Country Fact`)
        await page.locator("[role=tooltip]").waitFor()
        await page.keyboard.press("Escape")
        await until(async () => (await page.locator("[role=tooltip]").count()) === 0, `${label}: first Esc closes tooltip`)
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "detached" })
      }
      // Usable server still auto-focuses Test with no tooltip open.
      await rowOf(page, "Amsterdam").getByRole("button", { name: "Amsterdam", exact: true }).click()
      const usableDialog = details(page, "Amsterdam")
      await usableDialog.getByRole("button", { name: "Test" }).waitFor()
      assert.equal(await usableDialog.getByRole("button", { name: "Test" }).evaluate((el) => document.activeElement === el), true, "usable server still focuses Test")
      assert.equal(await page.locator("[role=tooltip]").count(), 0, "usable server opens with no tooltip")
    } finally {
      await close()
    }
  })

  test("active column-header filter highlights with brand tint, neutral foreground ink, and aria-description; offline PingCell opens structured status card; Used by popover matches 1-route 2-hop format", async () => {
    const lib = library([], [routeOf("home", "Home", { kind: "direct" }, [routeRule("r1", { kind: "group", group: AURORA }, { inline: ["a.example"] })])])
    const routed = (id, name) => slotView(id, 1, { name, exit: { kind: "route", route: "home" }, rules: [ruleView("r1", { kind: "group", group: AURORA }, { server: "l-fra", appliedServer: "l-fra", applied: { kind: "up", server: "l-fra" } })] }, lib.routes)
    daemon.set({
      ...lib,
      catalogue: daemon.catalogue().map((s) => (s.id === "l-par" ? { ...s, health: { ...s.health, verdict: "failed", current: true, incidents7d: 4 } } : s)),
      slots: new Map([["tv", routed("tv", "Apple TV")], ["lr", routed("lr", "Living room")]]),
    })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await rowOf(page, "Paris").waitFor()
      const countryBtn = page.locator("thead").getByRole("button", { name: "Filter servers by Country", exact: true })
      const sourceBtn = page.locator("thead").getByRole("button", { name: "Filter servers by Source", exact: true })
      assert.equal(await countryBtn.getAttribute("data-active"), null)
      assert.equal(await countryBtn.getAttribute("aria-description"), null)
      await openFilter(page, "Country")
      await page.getByRole("dialog").getByRole("option", { name: /France|Germany/ }).first().click()
      await page.keyboard.press("Escape")
      await openFilter(page, "Source")
      await page.getByRole("dialog").getByRole("option", { name: /Aurora/ }).click()
      await page.keyboard.press("Escape")
      for (const btn of [countryBtn, sourceBtn]) {
        assert.equal(await btn.getAttribute("data-active"), "true", "active header marked data-active")
        assert.equal(await btn.getAttribute("aria-description"), "Active filter", "active header announced to screen readers")
        assert.match(await btn.getAttribute("class"), /bg-brand-tint/, "active header tinted with brand pill")
        assert.equal(await btn.locator("svg.text-brand").count(), 0, "icon and filter mark keep uniform foreground ink")
      }
      await page.getByRole("button", { name: "Remove Country filter" }).click()
      await page.getByRole("button", { name: "Remove Source filter" }).click()

      const more = rowOf(page, "Frankfurt").locator("td[data-col=usedBy] [data-slot=used-by-more]")
      assert.equal(await shownWords(more), "1", "cell shows compact active exit count")
      await more.click()
      const popover = page.getByRole("dialog", { name: "Used by 1 exit" })
      await popover.waitFor()
      const carryLines = await popover.locator("[data-slot=carry]").evaluateAll((els) => els.map((el) => [...el.querySelectorAll("a")].map((a) => a.title)))
      assert.deepEqual(carryLines, [["All Aurora", "Home #1"]], "popover groups by active exit and deduplicates shared routes (U1)")
      assert.match(await popover.innerText(), /All Aurora\s+active for\s+Home\s+#1/)
      await page.keyboard.press("Escape")

      const pingBtn = rowOf(page, "Paris").locator("td[data-col=ping] button")
      await pingBtn.waitFor()
      await pingBtn.hover()
      const card = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Last online" })
      await card.waitFor()
      const cardText = await card.innerText()
      assert.match(cardText, /Status\s+Offline[\s\S]*Last online\s+\S+/, "offline PingCell shows status and last online without repeating struck ping")
      assert.equal(await card.locator("svg.lucide-history").count(), 0, "offline PingCell never emits an unlabeled clock row duplicating Last online")
      await rowOf(page, "Paris").locator("[data-slot=server-name]").click()
      const details = page.getByRole("dialog", { name: "Paris" })
      await details.waitFor()
      assert.match(await details.innerText(), /Paris[\s\S]*Offline[\s\S]*Last online\s+\S+/, "offline ServerDetails shows Offline in header and Last online row")
      await page.keyboard.press("Escape")
    } finally {
      await close()
    }
    /* On a group's own page, UsedByCell keeps the same pool parent shown on All servers and ServerDetails, and the green-tinted row carries no duplicate green dot beside its name. */
    const groupPage = await open("groups/all-aurora", { width: 1280 })
    try {
      const fraRow = rowOf(groupPage.page, "Frankfurt")
      assert.equal(await fraRow.locator("td[data-col=name] [role=img][aria-label='Carrying traffic']").count(), 0, "no duplicate green dot beside server name on tinted in-use row")
      const more = fraRow.locator("td[data-col=usedBy] [data-slot=used-by-more]")
      await more.waitFor()
      assert.equal(await shownWords(more), "1", "group page shows compact active exit count")
      await more.click()
      const pop = groupPage.page.getByRole("dialog", { name: "Used by 1 exit" })
      await pop.getByRole("link", { name: "All Aurora" }).waitFor()
    } finally {
      await groupPage.close()
    }
  })

  test("ServerDetails causes 0px header/dialog reflow on Test, omits redundant Online/Unchecked text, keeps Protocol visible across tablet/desktop widths, and keeps uniform leading gaps", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    await page.route((url) => url.pathname.endsWith("/probe"), (route) => route.fulfill({ status: 200, contentType: "application/json", headers: { "Sidegate-Revision": "1" },
      body: JSON.stringify({ lineage: "l-fra", verdict: "succeeded", pingMs: 75, newConnectionMs: null, at: new Date().toISOString() }) }))
    try {
      await rowOf(page, "Frankfurt").waitFor()
      // Uniform leading mark-to-mark gaps on All servers (status dot -> flag -> Name)
      const gaps = await rowOf(page, "Frankfurt").evaluate((tr) => {
        const dot = tr.querySelector("td[data-col=status] span[role=img] span.rounded-full").getBoundingClientRect()
        const flag = tr.querySelector("td[data-col=country] img").getBoundingClientRect()
        const name = tr.querySelector("td[data-col=name] [data-slot=server-name] > span").getBoundingClientRect()
        return { dotToFlag: Math.round(flag.left - dot.right), flagToName: Math.round(name.left - flag.right) }
      })
      assert.ok(Math.abs(gaps.dotToFlag - gaps.flagToName) <= 1, `uniform leading gaps on All servers: ${JSON.stringify(gaps)}`)
      assert.ok(gaps.dotToFlag <= 15 && gaps.flagToName <= 15, `tight leading gaps on All servers: ${JSON.stringify(gaps)}`)

      // ServerDetails omits redundant Online/Unchecked status words and causes 0px reflow when Test answers
      await rowOf(page, "Frankfurt").getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      await dialog.getByLabel("No reading in 7 days").waitFor()
      await dialog.evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      const headerText = await dialog.locator("[data-slot=dialog-header]").innerText()
      assert.doesNotMatch(headerText, /\b(Online|Unchecked)\b/, `header omits redundant Online/Unchecked text: ${headerText}`)
      assert.equal(await dialog.locator("[data-slot=dialog-header] [role=img]").count(), 1, "title dot carries accessible status label")
      const measure = () => dialog.evaluate((el) => ({
        dialogH: Math.round(el.getBoundingClientRect().height),
        rowsTop: Math.round(el.querySelector("[data-slot=rows]").getBoundingClientRect().top),
      }))
      const before = await measure()
      await dialog.getByRole("button", { name: "Test", exact: true }).click()
      await dialog.getByText("75 ms", { exact: true }).waitFor()
      const after = await measure()
      assert.deepEqual(after, before, `clicking Test causes 0px reflow: before=${JSON.stringify(before)}, after=${JSON.stringify(after)}`)
      await page.keyboard.press("Escape")

      // Protocol column stays visible across tablet and desktop widths (768, 1024, 1280)
      for (const width of [768, 1024, 1280]) {
        await page.setViewportSize({ width, height: 800 })
        await until(async () => await page.locator("thead th", { hasText: "Protocol" }).isVisible(), `Protocol stays visible at ${width}px`)
      }
    } finally {
      await close()
    }
    // Uniform leading gaps on Group tab (checkbox -> dot -> flag -> Name)
    const gp = await open("groups/all-aurora", { width: 1280 })
    try {
      await rowOf(gp.page, "Frankfurt").waitFor()
      const gaps = await rowOf(gp.page, "Frankfurt").evaluate((tr) => {
        const box = tr.querySelector("td[data-col=box] [role=checkbox]").getBoundingClientRect()
        const dot = tr.querySelector("td[data-col=status] span[role=img] span.rounded-full").getBoundingClientRect()
        const flag = tr.querySelector("td[data-col=country] img").getBoundingClientRect()
        const name = tr.querySelector("td[data-col=name] [data-slot=server-name] > span").getBoundingClientRect()
        return { boxToDot: Math.round(dot.left - box.right), dotToFlag: Math.round(flag.left - dot.right), flagToName: Math.round(name.left - flag.right) }
      })
      assert.ok(Math.abs(gaps.boxToDot - gaps.dotToFlag) <= 1 && Math.abs(gaps.dotToFlag - gaps.flagToName) <= 1, `uniform leading gaps on Group tab: ${JSON.stringify(gaps)}`)
    } finally {
      await gp.close()
    }
    // On a coarse pointer, Country's 44px tap area never steals the bottom edge of the Source link above it.
    const touch = await open("servers", { width: 390, height: 844, touch: true })
    try {
      const cdp = await touch.page.context().newCDPSession(touch.page)
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
      await rowOf(touch.page, "Frankfurt").getByRole("button", { name: "Frankfurt", exact: true }).tap()
      const dialog = touch.page.getByRole("dialog", { name: "Frankfurt" })
      await dialog.locator("[data-slot=rows]").waitFor()
      const hitOk = await dialog.evaluate((el) => {
        const src = el.querySelector("[data-slot=details-source-bar] a")
        const b = src.getBoundingClientRect()
        const hit = document.elementFromPoint(b.left + 8, b.bottom - 2)
        return Boolean(hit && src.contains(hit))
      })
      assert.equal(hitOk, true, "Country tap target does not steal Source link's bottom edge on coarse pointer")
    } finally {
      await touch.close()
    }
  })
})
