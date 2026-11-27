// The page end to end against the fake daemon: the Servers table, a server's week and its details.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { acme, groupView, server } from "./fake-daemon.mjs"
import { owners } from "./switch-harness.mjs"
import {
  servePage, auroraWithDown, BASE, browser, card, daemon, manyServers, nav, open, openFilter, readoutOf, requests, rowOf,
  rowsOf, shownWords, showOthers, tableOf, toast, toneOf, until, weekButton, weekPlace,
} from "./page-harness.mjs"

servePage()

/** The drawing's evening, Tuesday 17 November 2026 at 20:30 in Moscow, and a page opened then and there with its clock stopped. */
const EVENING = Date.parse("2026-11-17T20:30:00+03:00")

async function openAtEvening(path, width) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark", timezoneId: "Europe/Moscow" })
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

/** How a chart's readout in `scope`, a card's wrapper or a dialog, stands: from each key's last name to its value, from p50's name
 * to p95's key, how many lines the legend takes, each key's left edge, how far it reaches past the content's right edge, the
 * plot's top, the tone of each dash in it and whether any stands outside a value. */
const readoutBoxes = (scope) => scope.evaluate((el) => {
  const box = (n) => n.getBoundingClientRect()
  const legend = el.querySelector("[data-slot=chart-legend]")
  const keys = [...legend.children].filter((k) => k.dataset.slot === "chart-key")
  const names = (k) => [...k.querySelectorAll("[data-slot=chart-name]")]
  const ping = legend.querySelector("[data-key=ping]")
  const frame = el.matches("[data-slot=dialog-content]") ? el : el.firstElementChild
  const edge = box(frame).right - parseFloat(getComputedStyle(frame).paddingRight)
  const dashes = [...legend.querySelectorAll("*")].filter((n) => [...n.childNodes].some((c) => c.nodeType === 3 && c.textContent.includes("—")))
  const muted = getComputedStyle(legend.querySelector("[data-slot=chart-name]")).color
  return {
    gaps: keys.map((k) => Math.round(box(k.querySelector("[data-slot=chart-value]")).left - box(names(k).at(-1)).right)),
    marks: ping ? names(ping).slice(1).map((n) => { const mark = n.previousElementSibling; return { own: Math.round(box(n).left - box(mark).right), before: Math.round(box(mark).left - box(n.parentElement.previousElementSibling ?? names(ping)[0]).right) } }) : null,
    lines: new Set([...legend.querySelectorAll("[data-slot=chart-name], [data-slot=chart-value]")].map((n) => Math.round(box(n).top))).size,
    lefts: keys.map((k) => Math.round(box(k).left)),
    past: Math.round(Math.max(...keys.map((k) => box(k).right)) - edge),
    top: Math.round(box(el.querySelector("[data-slot=chart]")).top),
    dashes: dashes.map((d) => (getComputedStyle(d).color === muted ? "muted" : "plain")),
    bare: dashes.filter((d) => !d.closest("[data-slot=chart-value]")).length,
  }
})

describe("a long list of servers", () => {
  test("17. 358 servers on All servers cost one screen-width listener, no popover at rest and no week read until a name is reached", async () => {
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
      await until(async () => (await page.locator("tbody tr").count()) === 358, "every server")
      assert.ok((await page.evaluate(() => window.wideListeners)) <= 1, "one at most, however many rows")
      const weeks = () => requests("GET", "api/analytics").filter((r) => r.search.includes("lineage=l-")).length
      assert.equal(weeks(), 0)
      const name = page.getByRole("button", { name: "Node 7x", exact: true })
      await name.focus()
      await until(() => weeks() === 1, "the week of the name reached")
      assert.equal(await name.evaluate((el) => el === document.activeElement), true, "which keeps the keys")
    } finally {
      await close()
    }
  })
})

describe("the Servers table", () => {
  const H = (hours) => new Date(Date.now() - hours * 3600e3).toISOString()
  const names = (page) => page.locator("tbody tr td:nth-child(3)").allInnerTexts()

  test("17. Status, Country, Name, Source, Protocol, Ping, Stability and In use, with no Score, best first", async () => {
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Frankfurt").waitFor()
      const headers = (await page.locator("thead th").allInnerTexts()).map((h) => h.replace(/\s+/g, " ").trim())
      assert.deepEqual(headers.slice(0, 8), ["Status", "Country", "Name", "Source", "Protocol", "Ping p50 / p95", "Stability", "In use"], "Source shows with one source")
      assert.ok(!headers.some((x) => /Score|Up 7d/.test(x)), "All servers has no Score")
      assert.match(await rowOf(page, "Frankfurt").innerText(), /VLESS · TCP/)
      assert.equal(await page.getByRole("button", { name: "Group by config" }).count(), 0)
      assert.deepEqual((await names(page)).map((x) => x.trim()), ["Frankfurt", "Amsterdam", "Paris"], "best first by score")
    } finally {
      await close()
    }
  })

  test("17. a server both missing and unsupported reads Unsupported alike in its row, its details and the Exit menu, which takes no pick of it, and offers no Test", async () => {
    daemon.set({ catalogue: daemon.catalogue().map((l) => (l.id === "l-par" ? { ...l, presence: "missing", missingSince: new Date(Date.now() - 5 * 3600e3).toISOString(), supported: false } : l)) })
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
      const health = dialog.locator("[data-slot=row]").filter({ hasText: "Health" })
      await health.waitFor()
      assert.equal((await health.innerText()).replace(/\s+/g, " ").trim(), "Health Unsupported", "the details say what the row says")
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
      await line.getByText("No match", { exact: true }).waitFor()
      await line.getByRole("button", { name: "Clear filters", exact: true }).waitFor()
      await page.getByRole("button", { name: "Search", exact: true }).click()
      const search = page.getByPlaceholder("Search", { exact: true })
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
      await row.getByRole("button", { name: "Test", exact: true }).click()
      await row.getByText("222 ms", { exact: true }).waitFor()
      for (const [verdict, words, reason] of [["failed", "Failed", "No response"], ["unknown", "Not run", "No route"]]) {
        answer.verdict = verdict
        await row.getByRole("button", { name: "Test", exact: true }).click()
        const shown = row.getByRole("button", { name: `${words}: ${reason}` })
        await shown.hover()
        await until(async () => (await card(page).innerText().catch(() => "")) === reason, `${words}'s reason in its card`)
        await page.mouse.move(0, 0)
      }
      await row.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      await dialog.getByText("Country").waitFor()
      assert.equal(await dialog.locator("svg.lucide-history").count(), 1, "the reading's age beside the history sign")
      const labels = await dialog.locator("[data-slot=row] > span:first-child").allInnerTexts()
      assert.ok(labels.includes("Health") && !labels.includes("Checked"), `no Checked row: ${labels.join(", ")}`)
      await dialog.getByRole("button", { name: "Test", exact: true }).click()
      await dialog.getByRole("button", { name: "Not run: No route" }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. a Test with no answer for 30 s is its toast over the open details, whose Retry takes the press, and the details stay to show the answer", async () => {
    const { page, close } = await open("servers", { width: 1280, clock: true })
    try {
      let down = true
      await page.route("**/api/servers/l-fra/probe", (r) => (down ? r.abort() : r.continue()))
      await rowOf(page, "Frankfurt").getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Frankfurt" })
      await dialog.getByText("Country").waitFor()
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
      await row.getByRole("button", { name: "Test", exact: true }).click()
      await row.getByText("222 ms", { exact: true }).waitFor()
      await page.clock.fastForward(30_000)
      assert.equal(await row.getByText("222 ms", { exact: true }).count(), 1, "half a minute on, it stands")
      await page.clock.fastForward(31_000)
      await row.getByText("222 ms", { exact: true }).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. a server's dialog gives the reason for its status to the keyboard and a screen reader", async () => {
    const frankfurt = server("l-fra", "Frankfurt", "DE", 9)
    daemon.set({ catalogue: [server("l-ams", "Amsterdam", "NL", 15), { ...frankfurt, health: { ...frankfurt.health, verdict: "failed" } }] })
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Frankfurt").getByRole("button", { name: "Frankfurt", exact: true }).click()
      await page.getByRole("dialog").getByText("Offline", { exact: true }).waitFor()
      let reached = false
      for (let i = 0; i < 20 && !reached; i++) {
        await page.keyboard.press("Tab")
        reached = await page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Offline: Not responding")
      }
      assert.ok(reached, "Tab reaches the status, and its reason is part of its name")
      await until(async () => (await card(page).innerText().catch(() => "")) === "Not responding", "focus opens the reason's card")
    } finally {
      await close()
    }
  })

  test("17. a server with failovers and no reading this week shows Failovers and their count over the empty frame and its failover lines, in its name's card and its details alike, and one with only failed checks opens no card", async () => {
    const health = { ...server("l-fra", "Frankfurt", "DE", 9).health, incidents7d: 3 }
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9, { health }), server("l-ams", "Amsterdam", "NL", 15, { health: { ...health, incidents7d: 4 } })], analytics: failoversOnly })
    const { page, close } = await open("servers")
    try {
      await page.getByRole("button", { name: "Frankfurt", exact: true }).hover()
      const card = page.locator("[data-radix-popper-content-wrapper]:has([data-slot=chart-readout])")
      await card.locator("[data-slot=chart-frame]").waitFor()
      assert.equal(await readoutOf(card), "7d Failovers 2", "the window and the week's failovers, the ping keys held unseen")
      assert.equal(await card.locator("[data-slot=chart-frame] .recharts-reference-line").count(), 2, "the frame draws the week's two failover lines")
      await card.getByLabel("No reading in 7 days").waitFor()
      await page.mouse.move(0, 0)
      await card.waitFor({ state: "detached" })
      await page.getByRole("button", { name: "Frankfurt", exact: true }).click()
      const dialog = page.getByRole("dialog")
      await dialog.locator("[data-slot=chart-frame]").waitFor()
      assert.equal(await readoutOf(dialog), "7d Failovers 2", "the details read the same")
      assert.equal(await dialog.locator("[data-slot=chart-frame] .recharts-reference-line").count(), 2)
      await page.keyboard.press("Escape")
      await page.mouse.move(0, 0)
      await page.getByRole("button", { name: "Amsterdam", exact: true }).hover()
      await until(() => daemon.log().filter((r) => r.method === "GET" && r.path === BASE + "api/analytics").length >= 2, "Amsterdam's week asked for")
      await page.waitForTimeout(700)
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, "failed checks alone open no card that says Failovers 0")
    } finally {
      await close()
    }
  })

  /** A week of pings for Frankfurt, read slower than the hover card's open delay, and the heights `selector` takes frame by frame. */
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

  test("17. hovering a server with nothing in its week opens no card", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9), server("l-ams", "Amsterdam", "NL", 15)], analytics: weekOfPings, readDelay: SLOW_READ })
    const { page, close } = await open("servers")
    try {
      const name = page.getByRole("button", { name: "Amsterdam", exact: true })
      await name.waitFor()
      await watchHeights(page, "[data-radix-popper-content-wrapper]")
      await name.hover()
      await until(() => daemon.log().some((r) => r.method === "GET" && r.path === BASE + "api/analytics"), "the week asked for")
      await page.waitForTimeout(SLOW_READ["api/analytics"] + 600)
      assert.deepEqual(await heightsSeen(page), [null], "no card, not even while the week is read")
    } finally {
      await close()
    }
  })

  test("17. hovering a server with a week of pings opens its card once, at one size", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: weekOfPings, readDelay: SLOW_READ })
    const { page, close } = await open("servers")
    try {
      const name = page.getByRole("button", { name: "Frankfurt", exact: true })
      await name.waitFor()
      await watchHeights(page, "[data-radix-popper-content-wrapper]:has([data-slot=chart-readout])")
      await name.hover()
      const card = page.locator("[data-radix-popper-content-wrapper]:has([data-slot=chart-readout])")
      await card.getByText("Failovers").waitFor()
      await page.waitForTimeout(500)
      assert.equal(await card.locator("svg.recharts-surface").count(), 1, "the card holds the chart")
      const heights = await heightsSeen(page)
      assert.equal(heights.length, 2, `closed, then one height: ${heights}`)
      assert.equal(heights[0], null)
    } finally {
      await close()
    }
  })

  test("17. a server name's card reads 7d and the week's failovers over its chart at rest, names the seven local days ending today, today's bold, and on a place reads its six hours, its failovers and its pair in whole ms, in the line that was there", async () => {
    const fractional = (from, to, step, lineages) => weekOfPings(from, to, step, lineages).map((b) => ({ ...b, pingMedianMs: 67.39099999999999, pingP95Ms: 69.601 }))
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: fractional })
    const { page, close } = await open("servers")
    try {
      await page.getByRole("button", { name: "Frankfurt", exact: true }).hover()
      const card = page.locator("[data-radix-popper-content-wrapper]:has([data-slot=chart-readout])")
      await card.locator("svg.recharts-surface").waitFor()
      assert.equal(await readoutOf(card), "7d Failovers 0 Ping p50 p95", "at rest: the window, the week's failovers and the ping keys, the pair's place empty")
      const window = card.locator("[data-slot=chart-window]")
      assert.equal(await toneOf(window), "muted", "the window is muted, as a source's week has it")
      assert.ok((await window.boundingBox()).y + 4 < (await card.locator("[data-slot=chart-legend]").boundingBox()).y, "it heads the keys")
      assert.ok((await card.locator("[data-slot=chart-legend]").boundingBox()).y < (await card.locator("[data-slot=chart]").boundingBox()).y, "the keys stand over the plot")
      const rest = await readoutBoxes(card)
      const chart = card.locator("[data-slot=chart]")
      const box = await chart.boundingBox()
      for (const x of [0.9, 0.92]) await page.mouse.move(box.x + box.width * x, box.y + box.height * 0.5)
      await until(async () => (await window.innerText()) !== "7d", "the readout reads the place")
      const words = await readoutOf(card)
      assert.match(words, /^\w{3} \d\d:\d\d–\d\d:\d\d Failovers 0 Ping p50 p95 67 \/ 70 ms$/, `its six hours, and its pair in whole ms: ${words}`)
      assert.equal(await card.locator("[data-slot=chart-band]").count(), 1, "the band marks the place")
      assert.deepEqual((await readoutBoxes(card)).lefts, rest.lefts, "no key moves")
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

  test("17. a server's readout holds one line through rest, a place, one with no reading, 1204 / 3980 ms and 1204 / — ms, in the name's card at 1280 px and the details at 390 px: no key moves, each value 4 px after its name and the pair 8 px after p95, each line's mark 4 px before its name and 8 px after the name before it, nothing leaves the card, the chart's top stays, and a missing figure is the muted dash", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: slowWeek })
    await inMoscow(async () => {
      for (const [width, where] of [[1280, "card"], [390, "details"]]) {
        const { page, close } = await openAtEvening("servers", width)
        try {
          const name = page.getByRole("button", { name: "Frankfurt", exact: true })
          let scope
          if (where === "card") {
            await name.hover()
            scope = page.locator("[data-radix-popper-content-wrapper]:has([data-slot=chart-readout])")
          } else {
            await name.click()
            scope = page.getByRole("dialog")
          }
          await scope.locator("svg.recharts-surface").waitFor()
          await scope.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
          const label = `${where} at ${width} px`
          assert.equal(await readoutOf(scope), "7d Failovers 2 Ping p50 p95", `${label}: at rest`)
          const rest = await readoutBoxes(scope)
          assert.deepEqual({ gaps: rest.gaps, marks: rest.marks, lines: rest.lines, bare: rest.bare }, { gaps: [4, 8], marks: [{ own: 4, before: 8 }, { own: 4, before: 8 }], lines: 1, bare: 0 }, `${label}: at rest`)
          assert.ok(rest.past <= 0, `${label}: the line inside the card at rest, ${rest.past} px past`)
          for (const [back, want, dashes] of [[3, "Failovers 0 Ping p50 p95 70 / 104 ms", []], [2, "Failovers 0 Ping p50 p95", []], [0, "Failovers 2 Ping p50 p95 1204 / 3980 ms", []], [1, "Failovers 0 Ping p50 p95 1204 / — ms", ["muted"]]]) {
            const words = await placeAt(page, scope, back)
            assert.match(words, new RegExp(`^\\w{3} \\d\\d:\\d\\d–\\d\\d:\\d\\d ${want.replace(/[/]/g, "\\/")}$`), `${label}: ${words}`)
            const now = await readoutBoxes(scope)
            assert.deepEqual({ gaps: now.gaps, marks: now.marks, lines: now.lines, lefts: now.lefts, top: now.top, dashes: now.dashes, bare: now.bare },
              { gaps: [4, 8], marks: [{ own: 4, before: 8 }, { own: 4, before: 8 }], lines: 1, lefts: rest.lefts, top: rest.top, dashes, bare: 0 }, `${label}, ${want}`)
            assert.ok(now.past <= 0, `${label}, ${want}: nothing leaves the card, ${now.past} px past`)
          }
        } finally {
          await close()
        }
      }
    })
  })

  test("17. on a phone a tap on a server's chart reads its place and keeps it after the finger lifts, and a tap off the plot returns to 7d", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: weekOfPings })
    const pinged = /^\w{3} \d\d:\d\d–\d\d:\d\d Failovers 0 Ping p50 p95 9 \/ 13 ms$/
    for (const where of ["details", "name's card"]) {
      const { page, context, close } = await open("servers", { width: 390, touch: true })
      try {
        const name = page.getByRole("button", { name: "Frankfurt", exact: true })
        let scope
        if (where === "details") {
          await name.tap()
          scope = page.getByRole("dialog")
        } else {
          const at = await name.boundingBox()
          const cdp = await context.newCDPSession(page)
          await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: at.x + 10, y: at.y + at.height / 2 }] })
          await page.waitForTimeout(800)
          await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
          scope = page.locator("[data-radix-popper-content-wrapper]:has([data-slot=chart-readout])")
        }
        await scope.locator("svg.recharts-surface").waitFor()
        await scope.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
        const window = scope.locator("[data-slot=chart-window]")
        const box = await scope.locator("[data-slot=chart]").boundingBox()
        const placeX = (back) => box.x + 56 + ((27 - back + 0.5) * (box.width - 60)) / 28
        const y = box.y + 40
        await page.touchscreen.tap(placeX(0), y)
        await until(async () => (await window.innerText()) !== "7d", `${where}: a tap reads its place`)
        const read = await readoutOf(scope)
        assert.match(read, pinged, where)
        await page.waitForTimeout(600)
        assert.equal(await readoutOf(scope), read, `${where}: the place stays after the finger lifts`)
        assert.equal(await scope.locator("[data-slot=chart-band]").count(), 1, `${where}: and its band`)
        await page.touchscreen.tap(placeX(0), y)
        await page.waitForTimeout(600)
        assert.equal(await readoutOf(scope), read, `${where}: a second tap on the same place reads it still`)
        await page.touchscreen.tap(placeX(2), y)
        await until(async () => ![read, "7d"].includes(await window.innerText()) && pinged.test(await readoutOf(scope)), `${where}: a tap on another place reads that place`)
        await page.waitForTimeout(600)
        assert.match(await readoutOf(scope), pinged, `${where}: and keeps it`)
        assert.notEqual(await readoutOf(scope), read, where)
        await page.touchscreen.tap(placeX(0), box.y + box.height - 6)
        await until(async () => (await window.innerText()) === "7d", `${where}: a tap on the axis returns to the week`)
        await page.touchscreen.tap(placeX(0), y)
        await until(async () => (await window.innerText()) !== "7d", `${where}: after the axis, a tap on the plot reads its place again`)
        await page.waitForTimeout(600)
        assert.equal(await readoutOf(scope), read, `${where}: and keeps it`)
        await (where === "details" ? scope.getByText("Country", { exact: true }) : window).tap()
        await until(async () => (await window.innerText()) === "7d", `${where}: a tap off the chart returns to the week`)
        assert.equal(await scope.locator("[data-slot=chart-band]").count(), 0, where)
        await page.touchscreen.tap(placeX(0), y)
        await until(async () => (await readoutOf(scope)) === read, `${where}: and the next tap on the plot reads its place`)
        assert.equal(await scope.count(), 1, `${where}: open through every tap`)
      } finally {
        await close()
      }
    }
  })

  test("17. the arrow keys move the place on a server's focused chart in its details, Home and End take the ends, and leaving it returns to 7d", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: slowWeek })
    await inMoscow(async () => {
      const { page, close } = await openAtEvening("servers", 1280)
      try {
        await page.getByRole("button", { name: "Frankfurt", exact: true }).click()
        const dialog = page.getByRole("dialog")
        await dialog.locator("svg.recharts-surface").waitFor()
        const chart = dialog.getByRole("group", { name: "The week by six hours" })
        await chart.focus()
        const window = dialog.locator("[data-slot=chart-window]")
        await page.keyboard.press("ArrowLeft")
        await until(async () => /1204 \/ 3980 ms$/.test(await readoutOf(dialog)), "from the week, ArrowLeft takes the last place")
        await page.keyboard.press("ArrowLeft")
        await until(async () => /1204 \/ — ms$/.test(await readoutOf(dialog)), "and the one before it")
        await page.keyboard.press("ArrowRight")
        await until(async () => /1204 \/ 3980 ms$/.test(await readoutOf(dialog)), "ArrowRight moves back")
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
        assert.equal(await page.getByRole("dialog").getByText("Country", { exact: true }).isVisible(), true, `${label}: its facts stand while the week is read`)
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

  test("17. a hover card opened after its week went stale, on returning to the tab, waits for the new read and opens once at its size", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: failoversOnly, readDelay: SLOW_READ })
    const { page, close } = await open("servers")
    try {
      const name = page.getByRole("button", { name: "Frankfurt", exact: true })
      const card = page.locator("[data-radix-popper-content-wrapper]:has([data-slot=chart-readout])")
      await name.hover()
      await card.getByText("Failovers").waitFor()
      await nav(page).locator('a[href$="/sources/aurora"]').click()
      await page.getByPlaceholder("Search").waitFor()
      await page.waitForTimeout(STALE_MS)
      daemon.set({ analytics: weekOfPings })
      await page.goBack()
      await name.waitFor()
      await watchHeights(page, "[data-radix-popper-content-wrapper]:has([data-slot=chart-readout])")
      await name.hover()
      await card.locator("svg.recharts-surface").waitFor()
      await page.waitForTimeout(500)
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
      await page.getByRole("button", { name: "Search", exact: true }).click()
      await page.getByPlaceholder("Search").fill("false")
      await page.getByText("No match").waitFor()
      await page.getByPlaceholder("Search").fill("france")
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
      assert.deepEqual((await dialog.getByRole("option").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim()), ["Online 2", "Offline 1", "Unchecked 0"])
      await dialog.getByRole("option", { name: /Offline/ }).click()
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
      const mark = row.getByRole("img", { name: "Unchecked" })
      await mark.waitFor()
      assert.equal(await mark.getAttribute("title"), "Unchecked · Last checked 12d ago")
      assert.match(await mark.getAttribute("class"), /grayscale/)
      const old = row.getByRole("button", { name: "15 / 21 ms, measured 12d ago", exact: true })
      assert.match(await old.getAttribute("class"), /text-muted-foreground/)
      await old.focus()
      await until(async () => (await card(page).innerText().catch(() => "")) === "12d ago", "its card says how old")
      assert.doesNotMatch(await shownWords(row), /ago/, "the age is in the card alone")
      const fresh = rowOf(page, "Frankfurt").locator("td span[title='9 / 13 ms']")
      assert.equal(await fresh.count(), 1, "a current ping has no age")
      assert.doesNotMatch(await fresh.getAttribute("class") ?? "", /text-muted-foreground/)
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

  test("17. at 360 px the row a group is on is marked and tinted, though it isn't the first row and In use is hidden", async () => {
    const { page, close } = await open("groups/all-aurora", { width: 360 })
    try {
      await rowOf(page, "Paris").waitFor()
      assert.deepEqual((await page.locator("tbody tr td:nth-child(4)").allInnerTexts()).map((x) => x.trim()), ["Frankfurt", "Amsterdam", "Paris"], "the daemon's order puts the server in use second")
      assert.equal(await page.locator("thead th", { hasText: "In use" }).isVisible(), false, "In use is hidden")
      const marks = page.locator("tbody").getByRole("img", { name: /^In use: / })
      assert.equal(await marks.count(), 1)
      assert.equal(await marks.getAttribute("aria-label"), "In use: EU")
      assert.ok(await rowOf(page, "Amsterdam").getByRole("img", { name: "In use: EU" }).isVisible(), "the mark is on the row in use, in sight")
      const looks = await page.locator("tbody tr").evaluateAll((trs) => trs.map((tr) => getComputedStyle(tr).backgroundColor))
      assert.ok(looks[1] !== looks[0] && looks[0] === looks[2], `only the row in use is tinted: ${looks}`)
      const [mark, name] = await rowOf(page, "Amsterdam").evaluate((tr) => [tr.querySelector("[role=img][aria-label^='In use']"), tr.querySelector("td:nth-child(4) button")].map((el) => el.getBoundingClientRect().toJSON()))
      assert.ok(mark.width > 0 && mark.right <= name.left, "the mark sits before the name")
    } finally {
      await close()
    }
  })

  test("17. a group's header line is its dot, its name and its troubles in their words and colours, as a source's, with no count or ping, and a quiet week nothing", async () => {
    const group = daemon.group("all-aurora")
    daemon.set({ groups: new Map([["all-aurora", { ...group, moves7d: 2 }]]) })
    const { page, close } = await open("groups/all-aurora")
    try {
      const heading = page.locator("[data-slot=group-heading]")
      await heading.getByRole("img").first().waitFor()
      await page.locator("tbody tr").first().waitFor()
      assert.doesNotMatch(await heading.innerText(), /up|ms|\d/, "the table shows each server's dot and ping")
      assert.equal(await page.getByText(/failover/).count(), 0, "under 7 failovers is quiet")
      daemon.set({ groups: new Map([["all-aurora", { ...group, moves7d: 8 }]]) })
      await page.reload()
      const trouble = page.getByText("8 failovers in 7d", { exact: true }).first()
      await trouble.waitFor()
      assert.equal(await toneOf(trouble), "warn")
    } finally {
      await close()
    }
  })

  test("17. a group's header dot is its first choice's, and its count agrees with its rows", async () => {
    daemon.set({ catalogue: auroraWithDown("l-fra") })
    const { page, close } = await open("groups/all-aurora")
    try {
      const rows = page.locator("tbody tr")
      await until(async () => (await rows.count()) === 3, "the group's three rows")
      await rowOf(page, "Frankfurt").getByRole("img", { name: "Offline", exact: true }).waitFor()
      for (const name of ["Amsterdam", "Paris"]) await rowOf(page, name).getByRole("img", { name: "Online", exact: true }).waitFor()
      const header = page.locator("[data-slot=group-heading]").getByRole("img").first()
      await until(async () => (await header.getAttribute("title")) === "Offline · First choice: Not responding", "the dot is its first choice's")
    } finally {
      await close()
    }
  })

  test("17. a group reads Unchecked while nothing probed its first choice lately", async () => {
    const fra = server("l-fra", "Frankfurt", "DE", 9)
    daemon.set({ catalogue: [server("l-ams", "Amsterdam", "NL", 15), { ...fra, health: { ...fra.health, current: false, checkedAt: H(3) } }, server("l-par", "Paris", "FR", 19)] })
    const { page, close } = await open("groups/all-aurora")
    try {
      await rowOf(page, "Frankfurt").getByRole("img", { name: "Unchecked", exact: true }).waitFor()
      assert.equal(await page.locator("[data-slot=group-heading]").getByRole("img").first().getAttribute("title"), "Unchecked · First choice: Last checked 3h ago")
    } finally {
      await close()
    }
  })

  test("17. a server's details show no score, their facts as rows each value 12 px after the names, and the readout the name's card has over the chart, its days told apart", async () => {
    daemon.set({ catalogue: [server("l-fra", "Frankfurt", "DE", 9)], analytics: weekOfPings })
    const { page, close } = await open("servers")
    try {
      await page.getByRole("button", { name: "Frankfurt" }).click()
      const dialog = page.getByRole("dialog")
      await dialog.locator("svg.recharts-surface").waitFor()
      const words = await dialog.innerText()
      assert.doesNotMatch(words, /Score|× 1\.04|Failures/, "no score: Ping and Stability are its parts; and no Failures count")
      /* The dialog's opening zoom ends first, so every box is measured at one scale. */
      await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      const rows = await rowsOf(dialog)
      assert.deepEqual(rows.map((r) => r.words.split(" ")[0]), ["Country", "Health", "Ping", "Connect", "UDP", "Stability"])
      const names = Math.max(...rows.map((r) => r.name))
      assert.deepEqual(rows.map((r) => Math.round(r.value - names)), rows.map(() => 12), "each value 12 px after the names' column, the bars too")
      const readout = await readoutOf(dialog)
      assert.equal(readout, "7d Failovers 0 Ping p50 p95", "the readout, its window once")
      assert.equal(await toneOf(dialog.locator("[data-slot=chart-window]")), "muted")
      assert.doesNotMatch(words, /Incidents|Up 7d/)
      const days = await dialog.locator(".recharts-xAxis text").evaluateAll((ticks) => ticks.map((t) => t.textContent))
      const named = days.slice(1)
      assert.equal(new Set(named).size, named.length, `the axis tells its days apart: ${days.join(" ")}`)
      assert.ok(days.every((d) => /^[A-Z][a-z]$/.test(d)), `each by its two letters: ${days.join(" ")}`)
      await page.keyboard.press("Escape")
      await page.mouse.move(0, 0)
      await page.getByRole("button", { name: "Frankfurt" }).hover()
      const card = page.locator("[data-radix-popper-content-wrapper]:has([data-slot=chart-readout])")
      await card.locator("svg.recharts-surface").waitFor()
      assert.equal(await readoutOf(card), readout, "the card and the details read one line")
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
      assert.match(await week.getAttribute("aria-label"), /^2 failovers in the last 7 days, in use on [12] of them$/)
      await week.hover()
      assert.match(await weekPlace(page, { failover: 0 }), /^\w{3} \d\d:\d\d–\d\d:\d\d Failovers 2 In use 15m$/, "its six hours with failovers, and the quarter hour in use")
      assert.doesNotMatch(await card(page).innerText(), /%|Probe| h in use/)
      daemon.set({ analytics: () => [] })
      await page.reload()
      await until(async () => (await weekButton(page).getAttribute("aria-label").catch(() => "")) === "No failovers in the last 7 days, not in use", "nothing used it")
    } finally {
      await close()
    }
  })
})

describe("the Servers table at rest", () => {
  test("17. an offline server's row says Offline in words beside its name, is tinted and strikes its last ping, so it reads without the dot's colour", async () => {
    const frankfurt = server("l-fra", "Frankfurt", "DE", 9)
    daemon.set({ catalogue: [server("l-ams", "Amsterdam", "NL", 15), { ...frankfurt, health: { ...frankfurt.health, verdict: "failed" } }] })
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const down = rowOf(page, "Frankfurt")
      await down.locator("[data-slot=offline-tag]").waitFor()
      assert.equal(await down.locator("[data-slot=offline-tag]").innerText(), "Offline")
      assert.equal(await down.locator("[data-slot=offline-tag] svg.lucide-circle-alert").count(), 1, "an icon of its own, not a dot")
      assert.equal(await down.locator("[data-slot=offline-tag]").evaluate((el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) >= el.offsetHeight / 2), true, "a pill, as New is")
      assert.equal(await down.getAttribute("data-offline"), "true")
      assert.notEqual(await down.evaluate((tr) => getComputedStyle(tr).backgroundColor), "rgba(0, 0, 0, 0)", "the row tinted")
      assert.equal(await down.locator("[data-col=ping] .line-through").count(), 1, "its last ping struck through")
      const up = rowOf(page, "Amsterdam")
      assert.equal(await up.locator("[data-slot=offline-tag]").count(), 0, "a server online has none")
      assert.equal(await up.getAttribute("data-offline"), null)
    } finally {
      await close()
    }
  })

  test("17. a fact says at rest that it opens a card, words under a dotted rule and the bars on a ground under the pointer, and the name underlines anywhere on its row", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const row = rowOf(page, "Frankfurt")
      await row.waitFor()
      const header = page.locator("thead").getByRole("button", { name: "Stability", exact: true })
      assert.equal(await header.evaluate((el) => getComputedStyle(el).textDecorationStyle), "dotted", "the Stability header's dotted rule")
      const bars = row.locator("[data-col=stability] button")
      const ground = () => bars.evaluate((el) => getComputedStyle(el).backgroundColor)
      const before = await ground()
      await bars.hover()
      await until(async () => (await ground()) !== before, "the bars' ground under the pointer")
      const name = row.getByRole("button", { name: "Frankfurt", exact: true })
      await row.locator("[data-col=protocol]").hover()
      await until(async () => (await name.evaluate((el) => getComputedStyle(el).textDecorationLine)) === "underline", "the name underlined from anywhere on its row")
    } finally {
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
          await dialog.getByText("Country").waitFor()
          if (shut === "Escape") await page.keyboard.press("Escape")
          else await dialog.getByRole("button", { name: "Close" }).click()
          await dialog.waitFor({ state: "detached" })
          await until(() => name.evaluate((el) => el === document.activeElement), `the keys on Frankfurt's name after ${shut}`)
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
  /** The contrast of an element's text against the grounds drawn under it, every ancestor's composited on a canvas. */
  const contrastOf = (locator) => locator.evaluate((el) => {
    const g = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })
    const paint = (color) => { g.fillStyle = color; g.fillRect(0, 0, 1, 1); return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3) }
    paint("#fff")
    const grounds = []
    for (let at = el; at; at = at.parentElement) grounds.unshift(getComputedStyle(at).backgroundColor)
    let ground
    for (const color of grounds) ground = paint(color)
    const ink = paint(getComputedStyle(el).color)
    const lum = (rgb) => { const [r, gr, b] = rgb.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * gr + 0.0722 * b }
    const [hi, lo] = [lum(ink), lum(ground)].toSorted((a, b) => b - a)
    return (hi + 0.05) / (lo + 0.05)
  })
  const size = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })

  for (const [theme, least] of [["light", 5.5], ["dark", 7]]) {
    test(`17. ${theme}: Offline beside a name reads at ${least}:1 or more on its tinted row`, async () => {
      daemon.set({ catalogue: auroraWithDown("l-fra") })
      const { page, close } = await open("servers", { theme })
      try {
        const tag = rowOf(page, "Frankfurt").locator("[data-slot=offline-tag]")
        await tag.waitFor()
        const ratio = await contrastOf(tag)
        assert.ok(ratio >= least, `Offline at ${ratio.toFixed(2)}:1`)
      } finally {
        await close()
      }
    })
  }

  test("17. a server's name is underlined at rest inside its own box, goes to the ink under the pointer on its row, and to the accent ground on itself", async () => {
    const { page, close } = await open("servers", { theme: "light" })
    try {
      const name = rowOf(page, "Paris").locator("[data-slot=server-name]")
      await name.waitFor()
      const drawn = () => name.evaluate((el) => {
        const s = getComputedStyle(el)
        return { line: s.textDecorationLine, decoration: s.textDecorationColor, color: s.color, ground: s.backgroundColor }
      })
      const rest = await drawn()
      assert.equal(rest.line, "underline", "an underline at rest")
      assert.equal(await name.evaluate((el) => {
        const words = el.firstElementChild
        return getComputedStyle(words).overflow === "hidden" && parseFloat(getComputedStyle(words).paddingBottom) >= 2 && parseFloat(getComputedStyle(el).textUnderlineOffset) <= 2
      }), true, "the words cut inside a box that keeps 2px under them, the rule 2px under the line, so nothing cuts the rule")
      await rowOf(page, "Paris").locator("td").last().hover()
      await until(async () => (await drawn()).decoration !== rest.decoration, "the row's hover inks the rule")
      await page.waitForTimeout(300)
      const onRow = await drawn()
      await name.hover()
      await until(async () => (await drawn()).ground !== onRow.ground, "the name's own hover takes the accent ground")
      await page.waitForTimeout(300)
      const onName = await drawn()
      assert.equal(onName.color, onRow.color, "in the ink, not the primary")
      assert.notEqual(onName.decoration, onRow.decoration, "its rule in the full ink")
    } finally {
      await close()
    }
  })

  test("17. at 360 px the narrow columns' headers are their icons, Filter opening their filters, Stability's marks and header are 40px tall to tap; from 640 px the headers are 28px tall buttons, the icon and a chevron, inside their cells", async () => {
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
            assert.deepEqual(await size(header), [36, 28], `${column}'s header button`)
            assert.equal(await header.locator("svg.lucide-chevron-down").count(), 1, `${column}'s header has the chevron every filter header has`)
            assert.equal(await cell.evaluate((th) => th.scrollWidth <= th.clientWidth), true, `${column}'s button inside its cell`)
          }
        }
        const mark = rowOf(page, "Paris").locator("td[data-col=stability] button")
        const [w, h] = await size(mark)
        if (width < 640) {
          assert.ok(w >= 40 && h >= 40, `360 px: Stability's mark is ${w}×${h}`)
          assert.ok((await size(page.locator("thead").getByRole("button", { name: "Stability", exact: true })))[1] >= 40, "360 px: Stability's header is 40px tall")
        } else {
          assert.deepEqual(await size(rowOf(page, "Paris").getByRole("button", { name: "Test", exact: true })), [28, 28], "Test is a 28px icon button")
          assert.equal(await mark.evaluate((el) => getComputedStyle(el).borderTopStyle), "solid", "Stability's mark is a bordered pill at rest")
        }
      } finally {
        await close()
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

  test("17. at 360 px a filter chip's Edit and × stand 8px apart, each in a frame of its own", async () => {
    const { page, close } = await open("servers", { width: 360, height: 800 })
    try {
      await rowOf(page, "Paris").waitFor()
      await openFilter(page, "Country")
      await page.getByRole("dialog").getByRole("option", { name: /France/ }).click()
      await page.keyboard.press("Escape")
      const chip = page.getByRole("group", { name: "Country filter", exact: true })
      const [edit, remove] = await chip.locator("button").evaluateAll((buttons) => buttons.map((b) => {
        const r = b.getBoundingClientRect()
        const c = getComputedStyle(b)
        return { left: r.left, right: r.right, height: r.height, leftBorder: c.borderLeftWidth, rounded: [c.borderTopLeftRadius, c.borderTopRightRadius] }
      }))
      assert.ok(remove.left - edit.right >= 8, `${remove.left - edit.right}px between Edit and ×`)
      assert.equal(remove.leftBorder, "1px", "× has its own left edge")
      assert.ok([...edit.rounded, ...remove.rounded].every((r) => r !== "0px"), "every end rounded")
      assert.ok(edit.height >= 40 && remove.height >= 40, "both 40px tall")
    } finally {
      await close()
    }
  })

  test("17. at 360 px every control of the filter popover is 40px tall, its tabs, toggles and regions 8px apart in frames of their own, and the popover never scrolls sideways", async () => {
    const { page, close } = await open("servers", { width: 360, height: 800 })
    try {
      await rowOf(page, "Paris").waitFor()
      await page.getByRole("button", { name: "Filter", exact: true }).click()
      const dialog = page.getByRole("dialog")
      for (const tab of ["Status", "Country", "Name", "Source", "Protocol"]) {
        await dialog.getByRole("radio", { name: tab, exact: true }).click()
        await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
        /* A field is tapped anywhere in its frame. */
        const short = await dialog.locator("button, [cmdk-item], input").evaluateAll((els) => els.map((e) => e.closest("[data-slot=input-group]") ?? e)
          .filter((e) => e.offsetParent !== null && e.offsetHeight < 40 && !e.parentElement.closest("[cmdk-item]")).map((e) => `${e.textContent.trim() || e.getAttribute("aria-label")}: ${e.offsetHeight}px`))
        assert.deepEqual(short, [], `${tab}: every tab, toggle, region and row 40px tall`)
        /* Neighbours on one line stand 8px apart, each with its own edge all round. */
        const crowded = await dialog.locator("[role=radiogroup], [role=group][aria-label=Regions]").evaluateAll((groups) => groups.flatMap((group) => {
          const items = [...group.querySelectorAll(":scope > button")].map((b) => ({ b, r: b.getBoundingClientRect(), s: getComputedStyle(b) }))
          return items.flatMap(({ b, r, s }, i) => {
            const next = items[i + 1]
            const words = b.textContent.trim()
            const own = s.borderLeftWidth === "1px" && s.borderRightWidth === "1px" && [s.borderTopLeftRadius, s.borderTopRightRadius, s.borderBottomLeftRadius, s.borderBottomRightRadius].every((x) => x !== "0px")
            return [...(own ? [] : [`${words}: no frame of its own`]), ...(next && Math.abs(next.r.top - r.top) < 1 && next.r.left - r.right < 8 ? [`${words} → ${next.b.textContent.trim()}: ${next.r.left - r.right}px`] : [])]
          })
        }))
        assert.deepEqual(crowded, [], `${tab}: every tab, toggle and region 8px from the next, in a frame of its own`)
        assert.equal(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), true, `${tab}: no sideways scroll`)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360, `${tab}: the page neither`)
      }
    } finally {
      await close()
    }
  })

  for (const theme of ["light", "dark"]) {
    test(`17. in ${theme} a Save as group that takes no press is drawn as every filled button that can't act is, dashed, with no forbidding cursor, and still says why`, async () => {
      daemon.addAcme()
      const { page, close } = await open("servers", { width: 1280, theme })
      try {
        await rowOf(page, "Amsterdam").waitFor()
        await openFilter(page, "Country")
        await page.getByRole("dialog").getByRole("option", { name: /Japan/ }).click()
        await page.keyboard.press("Escape")
        const saveAs = page.getByRole("button", { name: "Save as group", exact: true })
        await until(async () => saveAs.isDisabled(), "Save as group takes no press")
        await saveAs.hover()
        /* The theme's colours come in by a transition as the page opens; read them once it ends. */
        await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)))
        const [own, filled] = await saveAs.evaluate((el) => {
          /* A disabled Save beside it, in the same place, draws what every filled button that can't act draws. */
          const save = Object.assign(document.createElement("button"), { disabled: true, textContent: "Save" })
          save.dataset.variant = "default"
          save.dataset.size = "default"
          el.after(save)
          const keys = ["color", "backgroundColor", "borderTopStyle", "borderTopColor", "borderTopWidth", "opacity", "cursor"]
          const read = (b) => Object.fromEntries(keys.map((k) => [k, getComputedStyle(b)[k]]))
          const both = [read(el), read(save)]
          save.remove()
          return both
        })
        assert.equal(own.borderTopStyle, "dashed")
        assert.equal(own.cursor, "default")
        assert.deepEqual(own, filled, `${theme}: as a disabled Save`)
        assert.equal(await saveAs.getAttribute("title"), "No servers match current filters")
        assert.notEqual(await saveAs.evaluate((el) => getComputedStyle(el).pointerEvents), "none", "its title in reach of the pointer")
      } finally {
        await close()
      }
    })
  }

  test("17. In use wraps between slot names, never inside one, so Apple TV stays on one line", async () => {
    owners()
    daemon.set({ slots: new Map(["eu", "home", "lab", "office", "kids"].map((id) => daemon.slot(id)).map((slot) => [slot.id, { ...slot, name: { eu: "Home", home: "Apple TV" }[slot.id] ?? slot.name }])) })
    let wrapped = 0
    for (const width of [900, 1024, 1100, 1280]) {
      const { page, close } = await open("servers", { width })
      try {
        const cell = rowOf(page, "Amsterdam").locator("td[data-col=inUse]")
        await cell.getByText(/Apple/).waitFor()
        const [lines, apple] = await cell.evaluate((td) => {
          const text = [...td.querySelectorAll("*")].flatMap((el) => [...el.childNodes]).find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.includes("Apple"))
          const all = document.createRange()
          all.selectNodeContents(text)
          const at = text.textContent.indexOf("Apple")
          const name = document.createRange()
          name.setStart(text, at)
          name.setEnd(text, at + "Apple TV".length)
          const tops = (range) => new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size
          return [tops(all), tops(name)]
        })
        if (lines > 1) wrapped++
        assert.equal(apple, 1, `${width} px: Apple TV on one line`)
      } finally {
        await close()
      }
    }
    assert.ok(wrapped > 0, "some width wraps the cell")
  })

  for (const theme of ["light", "dark"]) {
    test(`17. in ${theme}, Save as group taking no press is a dashed button whose words read 4.5:1, its reason in its title`, async () => {
      daemon.addAcme()
      const { page, close } = await open("servers", { theme })
      try {
        await rowOf(page, "Amsterdam").waitFor()
        await openFilter(page, "Country")
        await page.getByRole("dialog").getByRole("option", { name: /Japan/ }).click()
        await page.keyboard.press("Escape")
        const save = page.getByRole("button", { name: "Save as group", exact: true })
        await until(async () => save.isDisabled(), "Save as group takes no press")
        assert.equal(await save.getAttribute("title"), "No servers match current filters")
        const drawn = await save.evaluate(async (el) => {
          await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})))
          const c = getComputedStyle(el)
          return { opacity: c.opacity, border: c.borderTopStyle, pointer: c.pointerEvents }
        })
        assert.deepEqual(drawn, { opacity: "1", border: "dashed", pointer: "auto" }, "full strength, a dashed frame, its title under the pointer")
        const ratio = await contrastOf(save)
        assert.ok(ratio >= 4.5, `its words read ${ratio.toFixed(2)}:1`)
      } finally {
        await close()
      }
    })
  }

  test("17. a Test pressed with the daemon out of reach spins in the gauge's place at once, in the row and in the details", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      const row = rowOf(page, "Frankfurt")
      await row.waitFor()
      await page.route("**/api/**", (route) => route.abort())
      const gauge = row.getByRole("button", { name: "Test", exact: true })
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
      await page.getByRole("button", { name: "Search", exact: true }).click()
      await page.keyboard.type("zzzz")
      await clear("Clear search").click()
      await rowOf(page, "Paris").waitFor()
      assert.equal(await focused(), "Search", "Clear search gives the keys to Search")
      const dialog = await openFilter(page, "Status")
      await dialog.getByRole("option", { name: /Unchecked/ }).click()
      await page.keyboard.press("Escape")
      await clear("Clear filters").click()
      await rowOf(page, "Paris").waitFor()
      assert.equal(await focused(), "Filter", "Clear filters gives the keys to Filter")
    } finally {
      await close()
    }
  })
})
