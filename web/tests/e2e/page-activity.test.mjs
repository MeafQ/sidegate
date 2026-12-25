import assert from "node:assert/strict"
import { seedDemo } from "../../sim/demo-seed.ts"
import { slotView } from "./fake-daemon.mjs"
import { cardWords, daemon, ENGINES, engineTag, linesOf, nav, open, opened, phoneFaults, requests, test, toast, underPointer, until } from "./page-harness.mjs"

const reads = () => requests("GET", "api/activity/recording")
const presses = (control) => requests("POST", `api/activity/recording/${control}`)
const row = (page, destination) => page.locator("[data-slot=traffic-row]").filter({ has: page.locator("bdi", { hasText: new RegExp(`^${destination.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) })
const rows = (page) => page.locator("[data-slot=traffic-row]")
const meta = (page) => page.locator("[data-slot=traffic-meta] [role=status]")
const line = (page) => page.locator("[data-slot=table-line]")
const button = (page, name) => page.getByRole("button", { name, exact: true })
const trafficSearch = (page) => page.getByRole("textbox", { name: "Search traffic", exact: true })
const picker = (page) => button(page, "Filter")
const filters = (page) => page.locator("[data-slot=filter-controls]")
const chipText = async (page) => (await filters(page).locator("[data-chip-edit]").innerText()).trim()
const chips = (page) => filters(page).locator("[data-chip-edit]").allInnerTexts()
const removeFilter = (page, field) => filters(page).getByRole("button", { name: `Remove ${field} filter` })
const tab = (page, name) => opened(page).getByRole("tab", { name, exact: true })
async function openTab(page, name, filter = "Filter") {
  await button(page, filter).click()
  const target = tab(page, name)
  if (await target.getAttribute("aria-selected") !== "true") await target.click()
}
const option = (page, value) => opened(page).locator(`[data-pick="${value}"]`)
const optionIds = (page) => opened(page).locator("[data-pick]").evaluateAll((els) => els.map((el) => el.getAttribute("data-pick")))
/** A row's words, each run of spaces as one. */
const optionText = async (page, value) => (await option(page, value).innerText()).replace(/\s+/g, " ").trim()
async function choose(page, value, words = { picker: "Filter", connection: "Connection", client: "Client" }) {
  await openTab(page, value.startsWith("client:") ? words.client : words.connection, words.picker)
  await option(page, value).click()
  await opened(page).waitFor({ state: "detached" })
}
/** The table's column headers, as shown. */
const heads = (page) => page.locator("thead th").allInnerTexts()
/** Wide enough that Source and Exit each stand in a column of their own. */
const WIDE = 1440
/** Record or Stop, the one button that turns from one to the other. */
const recorderButton = (page) => page.locator("button[data-control=recording]").first()
/** Where Record or Stop and Clear stand, to the pixel. */
const controlBoxes = async (page) => {
  const [main, clear] = await Promise.all([recorderButton(page).boundingBox(), button(page, "Clear").or(button(page, "Очистить")).boundingBox()])
  return { width: main.width, clearX: clear.x }
}
/** What the recorder's requests carried: each one's token header, and its address. */
function recorderRequests(page) {
  const seen = []
  page.on("request", (request) => { if (request.url().includes("api/activity/recording")) seen.push({ url: request.url(), token: request.headers()["x-sidegate-record"] }) })
  return seen
}
/** Lets the page's next owner read land: the poll's two seconds and its answer. */
async function poll(page, ms = 2_100) {
  const before = reads().length
  await page.clock.fastForward(ms)
  await until(() => reads().length > before && reads().every((r) => r.status !== 0), "the next read answered")
}
const SNIFFED = { slot: "appletv", destination: "cdn.video.example:443", originalDestination: "203.0.113.8:443", protocol: "tls", rule: "h1", exit: { kind: "server", server: "de" } }

for (const engine of ENGINES) test(`Traffic keeps its width as recording and search toggle page overflow (${engine})`, engineTag(engine), async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true, width: 1280, height: 540, engine })
  try {
    await page.addStyleTag({ content: "::-webkit-scrollbar { width: 15px } ::-webkit-scrollbar-thumb { background: gray }" })
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    const scroller = page.locator("[data-scroller]")
    const overflow = () => scroller.evaluate((el) => el.scrollHeight > el.clientHeight)
    const positions = async () => [await scroller.evaluate((el) => el.clientWidth), (await controlBoxes(page)).clearX, (await page.locator("[data-slot=traffic-meta]").boundingBox()).width]
    const empty = await positions()
    assert.equal(await overflow(), false)
    for (let i = 1; i <= 24; i++) daemon.recordHit({ slot: "appletv", destination: `203.0.113.${i}:443` })
    await poll(page)
    await until(overflow, "the recorded destinations need scrolling")
    assert.deepEqual(await positions(), empty)
    await scroller.evaluate((el) => { el.scrollTop = el.scrollHeight })
    assert.ok(await scroller.evaluate((el) => el.scrollTop > 0))
    await trafficSearch(page).fill("203.0.113.1:443")
    await until(async () => (await rows(page).count()) === 1, "one destination left")
    assert.equal(await overflow(), false)
    assert.deepEqual(await positions(), empty)
  } finally { await close() }
})

test("Traffic opens idle from navigation and reads once, Record starts empty and hears only new connections, a sniffed domain's exit and rule inspect in place, and navigating away keeps the recording alive with a sidebar dot", async () => {
  seedDemo(daemon)
  const { page, close } = await open("", { clock: true, width: WIDE })
  const sent = recorderRequests(page)
  try {
    const entry = nav(page).getByRole("link", { name: "Traffic" })
    await entry.waitFor()
    assert.equal(reads().length, 0, "the Dashboard reads no recording")
    await entry.click()
    await page.waitForURL(/\/traffic$/)
    await until(async () => (await page.locator("header h1").innerText()) === "Traffic", "the page's name in the top bar")
    await line(page).getByText("Press Record to capture new connections.", { exact: true }).waitFor()
    await until(async () => (await meta(page).innerText()) === "0 destinations", "idle in the meta strip")
    assert.equal(reads().length, 1, "one read as the page opens")
    await page.clock.fastForward(20_000)
    await page.waitForTimeout(200)
    assert.equal(reads().length, 1, "an idle page never polls")
    assert.equal(await rows(page).count(), 0)
    assert.equal(await button(page, "Clear").isDisabled(), true, "Clear stands by, with nothing to clear")
    assert.equal(await recorderButton(page).getAttribute("data-variant"), "outline")
    const idle = await controlBoxes(page)
    assert.equal(await picker(page).count(), 1, "one Filter button for connections and clients")
    assert.deepEqual(await chips(page), [])
    assert.equal(requests("GET", "api/unifi/clients").length, 0, "inventory waits for the picker")
    await picker(page).click()
    assert.deepEqual(await opened(page).getByRole("tab").allInnerTexts(), ["Connection", "Client"])
    assert.deepEqual(await optionIds(page), [...daemon.slots().map((slot) => `slot:${slot.id}`), "slot:gateway"])
    assert.equal(requests("GET", "api/unifi/clients").length, 0, "connections need no inventory")
    await tab(page, "Client").click()
    await option(page, "client:192.168.20.9").waitFor()
    assert.equal(await opened(page).locator("[data-slot=clients-hint]").count(), 0)
    await page.keyboard.press("Escape")
    assert.equal(await page.locator("[data-slot=traffic-sources], [data-slot=traffic-pills]").count(), 0, "no rail and no pills")

    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    assert.equal(presses("start").length, 1)
    assert.equal(JSON.parse(presses("start")[0].body).slot, "", "all connections")
    assert.equal(await recorderButton(page).getAttribute("data-variant"), "destructive")
    assert.match(await recorderButton(page).innerText(), /^Stop 00:0\d$/, "Stop carries the running time")
    const stopping = await controlBoxes(page)
    assert.equal(stopping.clearX, idle.clearX, "Clear holds its place as Stop grows leftward")
    assert.ok(idle.width < stopping.width, `Record is compact: ${idle.width} < ${stopping.width}`)
    assert.equal(await button(page, "Record").count(), 0)
    assert.equal(await recorderButton(page).evaluate((el) => el === document.activeElement), true, "the keys stay on the button")
    assert.equal(await picker(page).isDisabled(), false, "the picker stays free while recording")
    await poll(page)
    await line(page).getByText("Waiting for new connections…").waitFor()
    assert.equal(await rows(page).count(), 0, "flows open before Record add no row")
    assert.equal(await meta(page).innerText(), "0 destinations")
    assert.equal(await button(page, "Clear").isDisabled(), true)

    daemon.recordHit({ slot: "appletv", destination: "203.0.113.8:443" })
    await poll(page)
    const tv = row(page, "203.0.113.8:443")
    await tv.waitFor()
    assert.doesNotMatch(await tv.innerText(), /open|Already open/, "Hits is a single plain count with no open-flow sub-line")
    assert.equal(await button(page, "Clear").isDisabled(), false, "Clear once there are rows")
    daemon.recordHit(SNIFFED)
    await poll(page)
    const sniffed = row(page, "cdn.video.example:443")
    await sniffed.waitFor()
    assert.match(await sniffed.innerText(), /TCP · TLS · 203\.0\.113\.8:443/)
    assert.match(await sniffed.innerText(), /Apple TV/)
    await until(async () => (await meta(page).innerText()) === "2 destinations", "the one count while recording")
    await page.clock.fastForward(61_000)
    await until(async () => /^Stop 01:0\d$/.test(await recorderButton(page).innerText()), "the time ticks on")
    assert.equal((await controlBoxes(page)).clearX, idle.clearX, "and Clear still holds its place")
    await poll(page)

    const tokens = new Set(sent.map((r) => r.token))
    assert.equal(tokens.size, 1, "one token for the page's every recorder request")
    assert.match([...tokens][0], /^[0-9a-f]{32}$/)
    assert.ok(sent.every((r) => !r.url.includes([...tokens][0])), "the token never stands in an address")
    assert.equal(await page.evaluate((token) => JSON.stringify({ ...localStorage }).includes(token) || JSON.stringify({ ...sessionStorage }).includes(token), [...tokens][0]), false, "nor in web storage")

    /* Clicking the exit server opens ServerFact in place without leaving Traffic; clicking the matched rule opens RouteRows
     * with the winning rule highlighted, and only the route header link inside the popover navigates to the tester. */
    const exitServer = sniffed.locator("[data-slot=exit-server]")
    await exitServer.click()
    await page.locator("[role=tooltip]").filter({ hasText: "Germany" }).filter({ hasText: "Stability" }).waitFor()
    assert.match(page.url(), /\/traffic$/, "inspecting the server stays on Traffic")
    await page.keyboard.press("Escape")

    const matchTrigger = sniffed.locator("[data-slot=route-match]")
    assert.match(await matchTrigger.innerText(), /^Rule 1 · /, "shows the rule number and match summary")
    await matchTrigger.click()
    const routePopover = page.locator("[data-slot=popover-content][data-state=open]")
    await routePopover.locator("[data-slot=route-row][data-route=h1][data-matched=true]").waitFor()
    assert.equal(await routePopover.locator("[data-slot=route-row][data-matched=true]").count(), 1, "only the winning rule is highlighted")
    assert.match(page.url(), /\/traffic$/, "opening the route breakdown keeps the recording alive")
    assert.equal(daemon.recording()?.state, "recording")

    assert.equal(await matchTrigger.evaluate((el) => el === document.activeElement), true, "Chromium keeps focus on the clicked rule")
    daemon.recordHit({ slot: "eu", destination: "newer.example:443" })
    await poll(page)
    await row(page, "newer.example:443").waitFor()
    assert.match(await rows(page).last().innerText(), /newer\.example/, "the focused rule holds its row in place")

    await routePopover.getByRole("link", { name: "Test cdn.video.example in Home" }).click()
    await page.waitForURL(/\/routes\/home$/)
    const search = page.getByRole("textbox", { name: "Search rules or domain/IP" })
    await until(async () => (await search.inputValue()) === "cdn.video.example", "the destination's host in the route's search")
    assert.equal(page.url().includes("cdn"), false, "the destination never stands in the address")
    assert.equal(presses("stop").length, 0, "navigating away does not stop the recording")
    assert.equal(presses("clear").length, 0, "nor clear it")
    assert.equal(daemon.recording()?.state, "recording", "the recording stays alive across in-app navigation")
    await nav(page).locator("[data-slot=recording-dot]").waitFor()

    /* Returning to Traffic keeps the live recording and its rows intact. */
    await nav(page).getByRole("link", { name: "Traffic" }).click()
    await page.waitForURL(/\/traffic$/)
    await button(page, "Stop").waitFor()
    await row(page, "cdn.video.example:443").waitFor()
    await button(page, "Stop").click()
    await button(page, "Record").waitFor()
    assert.equal(await nav(page).locator("[data-slot=recording-dot]").count(), 0, "stopping hides the sidebar recording dot")

    /* Stopped snapshots also survive in-app navigation until explicitly cleared. */
    await nav(page).getByRole("link", { name: "Dashboard" }).click()
    await until(async () => (await page.locator("header h1").innerText()) === "Dashboard", "navigated to Dashboard")
    await nav(page).getByRole("link", { name: "Traffic" }).click()
    await page.waitForURL(/\/traffic$/)
    await row(page, "cdn.video.example:443").waitFor()
    assert.equal(await button(page, "Clear").isDisabled(), false)
  } finally { await close() }
})

test("Network names keep each routing address searchable and test that IP. Unknown exits stay unknown", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true, width: WIDE })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    const named = { slot: "dns", ...MACBOOK, destination: "mail.example:993", protocol: "tls", rule: "d4", exit: { kind: "server", server: "de" } }
    for (const ip of ["198.51.100.8", "198.51.100.9"]) daemon.recordHit({ ...named, originalDestination: ip + ":993", byAddress: true })
    daemon.recordHit({ ...named, destination: "shop.example:443", originalDestination: "198.51.100.8:443", rule: "d2" })
    /* The same name at the same address, said too late for its exit. */
    daemon.recordHit({ ...named, destination: "late.example:443", originalDestination: "198.51.100.8:443", rule: "d2" })
    daemon.recordHit({ ...named, destination: "late.example:443", originalDestination: "198.51.100.8:443", byAddress: true, rule: null })
    daemon.recordHit({ ...named, destination: "www.youtube.com:443", rule: "d2" })
    daemon.recordHit({ slot: "eu", destination: "unknown.example:443" })
    await poll(page)
    const unknown = row(page, "unknown.example:443")
    await unknown.waitFor()
    assert.equal(await unknown.locator("td").nth(2).innerText(), "—", "the applied server cannot fill an unknown decision")
    assert.doesNotMatch(await row(page, "www.youtube.com:443").innerText(), /by address/)
    const shop = await row(page, "shop.example:443").innerText()
    assert.match(shop, /TCP · TLS · 198\.51\.100\.8:443/)
    assert.doesNotMatch(shop, /by address/, "its name was read before its exit was picked")
    const search = trafficSearch(page)
    await search.fill("late.example")
    await until(async () => (await rows(page).count()) === 2, "one name by name and by address")
    assert.equal((await rows(page).allInnerTexts()).filter((words) => words.includes("by address")).length, 1, "the late one alone, on the same port")
    await search.fill("mail.example")
    await until(async () => (await rows(page).count()) === 2, "one name on two IPs")
    await search.fill("198.51.100.8:993")
    await until(async () => (await rows(page).count()) === 1, "the first address alone")
    assert.match(await rows(page).innerText(), /TCP · TLS · 198\.51\.100\.8:993 · by address/)
    assert.equal(await cardWords(rows(page).getByRole("button", { name: /^by address/ })), "The exit was picked before the name was known, so domain rules didn’t apply.")
    await rows(page).locator("[data-slot=route-match]").click()
    await page.getByRole("link", { name: "Test 198.51.100.8 in Household" }).click()
    await page.waitForURL(/\/routes\/household$/)
    const testInput = page.getByRole("textbox", { name: "Search rules or domain/IP" })
    await until(async () => (await testInput.inputValue()) === "198.51.100.8", "test the route by address")
  } finally { await close() }
})

test("on a phone a row names its server and its rule whole where they fit", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true, width: 390, height: 844, touch: true })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    daemon.recordHit(SNIFFED)
    await poll(page)
    const sniffed = row(page, SNIFFED.destination)
    for (const [slot, words] of [["exit-server", "Germany"], ["route-match", /^Rule 1 · /]]) {
      const shown = sniffed.locator(`[data-slot=${slot}] .truncate`).filter({ hasText: words })
      await shown.waitFor()
      assert.ok(await shown.evaluate((el) => el.scrollWidth <= el.clientWidth), `${await shown.innerText()} is whole`)
    }
  } finally { await close() }
})

test("what a narrow row folds under its destination shares a line where both fit, else takes two, and no press reaches into another", async () => {
  /* The lines each pair takes, in the order of `pairs`; null where it fits or not by a pixel or two. */
  for (const [locale, stop, direct, lines] of [
    ["en-US", "Stop", "Direct", { 768: [1, 1, 2], 390: [1, 1, 1], 320: [1, 2, 2] }],
    ["ru-RU", "Стоп", "Напрямую", { 768: [1, 2, 2], 390: [1, null, 2], 320: [1, 2, 2] }],
  ]) {
    seedDemo(daemon)
    const { page, close } = await open("traffic", { clock: true, width: 768, height: 1000, touch: true, locale })
    try {
      await recorderButton(page).click()
      await button(page, stop).waitFor()
      daemon.recordHit({ slot: "eu", destination: FILES, exit: { kind: "server", server: "de" }, ...MACBOOK })
      daemon.recordHit({ slot: "appletv", destination: "api.auth.example:443", exit: { kind: "direct" } })
      daemon.recordHit({ slot: "laptop", destination: "github.com:443", rule: "w1", exit: { kind: "server", server: "de" } })
      await poll(page)
      const [who, byDefault, byRule] = [FILES, "api.auth.example:443", "github.com:443"].map((destination) => row(page, destination))
      await byRule.waitFor()
      const pairs = {
        "client and connection": { client: who.getByText(MACBOOK.clientName, { exact: true }), connection: who.getByText("EU", { exact: true }) },
        "Direct and Everything else": { exit: byDefault.getByText(direct, { exact: true }), rule: byDefault.locator("[data-slot=route-match]") },
        "server and rule": { exit: byRule.locator("[data-slot=exit-server]"), rule: byRule.locator("[data-slot=route-match]") },
      }
      for (const width of [768, 390, 320]) {
        await page.setViewportSize({ width, height: 1000 })
        for (const [i, [name, pair]] of Object.entries(pairs).entries()) {
          const expected = lines[width][i]
          /* The page can still be laying itself out for the new width between the two boxes' reads. */
          if (expected !== null) await until(async () => (await linesOf(pair)).length === expected, `${locale} ${width} px: ${name} on ${expected} line(s)`)
        }
        assert.deepEqual(await phoneFaults(page, "[data-slot=traffic-rows]"), { overlaps: [], sideways: [] }, `${locale} ${width} px`)
      }
    } finally { await close() }
  }
})

for (const engine of ENGINES) test(`live reordering clears a hover and keeps server and route details on their row until it leaves view in ${engine}`, engineTag(engine), async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { engine, clock: true, width: WIDE, height: 720 })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    const at = Date.now()
    const newer = (i) => daemon.recordHit({ slot: "eu", destination: `new${i}.example:443`, at: at + i * 1000 })
    daemon.recordHit({ ...SNIFFED, at })
    await poll(page)
    const sniffed = row(page, SNIFFED.destination)
    const match = sniffed.locator("[data-slot=route-match]")
    const server = sniffed.locator("[data-slot=exit-server]")
    await server.hover()
    const tip = page.locator("[role=tooltip]").filter({ hasText: "Germany" })
    await tip.waitFor()
    newer(1)
    await poll(page)
    await until(async () => (await rows(page).first().innerText()).includes("new1.example"), "the hovered row moved")
    await tip.waitFor({ state: "detached" })

    // Reproduce macOS WebKit's unfocused click. Linux WebKit and Chromium focus buttons on mousedown, holding the rows still.
    const clickWithoutFocus = async (trigger) => {
      await trigger.evaluate((el) => el.addEventListener("mousedown", (e) => e.preventDefault(), { once: true }))
      await trigger.click()
    }
    const follows = async (trigger, surface, i) => {
      assert.equal(await sniffed.evaluate((el) => el.matches(":focus-within")), false, "the open row is free to move")
      const before = await trigger.boundingBox()
      newer(i)
      await poll(page)
      await until(async () => (await trigger.boundingBox()).y > before.y + 30, "the open row moved")
      await until(async () => {
        const [at, box] = await Promise.all([trigger.boundingBox(), surface.boundingBox()])
        return Math.abs(box.y - at.y - at.height - 4) <= 1 || Math.abs(at.y - box.y - box.height - 4) <= 1
      }, "the details stayed on their row")
    }
    await clickWithoutFocus(server)
    await tip.waitFor()
    await follows(server, tip, 2)
    await page.keyboard.press("Escape")
    await tip.waitFor({ state: "detached" })
    await clickWithoutFocus(match)
    const popup = page.locator("[data-slot=popover-content][data-state=open]")
    await popup.locator("[data-route=h1][data-matched=true]").waitFor()
    await follows(match, popup, 3)
    for (let i = 4; i < 15; i++) newer(i)
    await poll(page)
    await until(async () => (await rows(page).count()) === 15, "new rows keep arriving")
    await popup.waitFor({ state: "detached" })
    assert.equal(daemon.recording().state, "recording")
    assert.equal(presses("stop").length, 0)
  } finally { await close() }
})

test("Stop freezes the rows and the polling, Clear while recording starts over empty, and Clear after Stop returns to idle", async () => {
  seedDemo(daemon)
  daemon.set({ activity: { tcpAvailable: true, items: [{ slot: "socks", network: "tcp", destination: "b.example:443", flows: 2 }] } })
  const { page, close } = await open("traffic", { clock: true })
  try {
    await button(page, "Record").click()
    await line(page).getByText("Waiting for new connections…").waitFor()
    await until(async () => (await meta(page).innerText()) === "0 destinations", "recording from zero")

    daemon.recordHit({ slot: "socks", destination: "a.example:443", up: 100, down: 2_000 })
    await poll(page)
    await row(page, "a.example:443").waitFor()
    const first = daemon.recording().generation
    await button(page, "Clear").click()
    await line(page).getByText("Waiting for new connections…").waitFor()
    assert.equal(await rows(page).count(), 0, "Clear wipes the rows")
    assert.notEqual(daemon.recording().generation, first, "and starts a new generation")
    await button(page, "Stop").waitFor()
    await until(async () => await button(page, "Clear").isDisabled(), "nothing left to clear")
    assert.equal(await recorderButton(page).evaluate((el) => el === document.activeElement), true, "the keys go to Stop")
    await poll(page)
    assert.equal(await rows(page).count(), 0, "a cleared recording stays empty until a new connection")

    daemon.recordHit({ slot: "socks", destination: "b.example:443", up: 100, down: 2_000 })
    await poll(page)
    const b = row(page, "b.example:443")
    await b.waitFor()
    const hitsBeforeStop = await b.innerText()
    assert.doesNotMatch(hitsBeforeStop, /open/, "no open-flow sub-line while recording")
    await trafficSearch(page).fill("nothing.example")
    await line(page).getByText("No match").waitFor()
    assert.equal(await button(page, "Clear").isDisabled(), false, "Clear stays on while a search hides every row")
    await trafficSearch(page).fill("")
    await b.waitFor()

    await button(page, "Stop").click()
    await until(async () => /^1 destination · Stopped at \d\d:\d\d:\d\d$/.test(await meta(page).innerText()), "the frozen summary")
    await button(page, "Record").waitFor()
    assert.equal(await button(page, "Clear").isDisabled(), false)
    assert.equal(await b.innerText(), hitsBeforeStop, "stopping changes nothing in the row")
    const frozen = reads().length
    await page.clock.fastForward(30_000)
    await page.waitForTimeout(200)
    assert.equal(reads().length, frozen, "a stopped recording asks nothing")
    assert.match(await b.innerText(), /2\.1 KB/, "and keeps its rows on the page")

    await button(page, "Clear").click()
    await line(page).getByText("Press Record to capture new connections.").waitFor()
    await until(async () => (await meta(page).innerText()) === "0 destinations", "idle again")
    assert.equal(await button(page, "Clear").isDisabled(), true)
    assert.equal(await recorderButton(page).evaluate((el) => el === document.activeElement), true, "the keys go to Record")
    assert.equal(daemon.recording(), null)
  } finally { await close() }
})

test("Another tab's recording shows busy with no rows and a locked Record, a Start it beats is refused, and the page unlocks once it ends", async () => {
  seedDemo(daemon)
  daemon.recordElsewhere()
  daemon.recordHit(SNIFFED)
  const { page, close } = await open("traffic", { clock: true })
  try {
    await page.getByText(/Another tab is recording\. Its destinations stay private to that tab/).waitFor()
    await until(async () => (await meta(page).innerText()) === "Recording active in another tab", "busy in the meta strip")
    assert.equal(await button(page, "Record").isDisabled(), true)
    assert.equal(await button(page, "Clear").isDisabled(), true)
    assert.equal(await rows(page).count(), 0, "nothing of the other tab's leaks")
    await poll(page, 5_100)
    daemon.recordElsewhere(false)
    await poll(page, 5_100)
    await until(async () => !(await button(page, "Record").isDisabled()), "Record unlocks")
    await until(async () => (await meta(page).innerText()) === "0 destinations", "idle once the other tab ends")
    const settled = reads().length
    await page.clock.fastForward(12_000)
    await page.waitForTimeout(200)
    assert.equal(reads().length, settled, "idle again, it stops polling")

    daemon.recordElsewhere()
    await button(page, "Record").click()
    await toast(page, "Couldn’t start recording").getByText("Another tab is recording.").waitFor()
    await page.getByText(/Another tab is recording\. Its destinations/).waitFor()
    assert.equal(await button(page, "Record").isDisabled(), true)
  } finally { await close() }
})

test("A Start with no answer reads the truth back and offers Retry where it was pressed", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic")
  try {
    await line(page).getByText("Press Record to capture new connections.").waitFor()
    await page.route("**/api/activity/recording/start", (route) => route.abort())
    await button(page, "Record").click()
    await page.getByText("Request timed out").waitFor()
    assert.equal(daemon.recording(), null)
    await page.unroute("**/api/activity/recording/start")
    await page.getByRole("button", { name: "Retry" }).click()
    await button(page, "Stop").waitFor()
    await line(page).getByText("Waiting for new connections…").waitFor()
    assert.equal(await page.getByText("Request timed out").count(), 0)
  } finally { await close() }
})

test("Repeated destinations count once, sort by every column with ties by connection name, and rows hold still while the table has focus", async () => {
  seedDemo(daemon)
  daemon.set({ activity: { tcpAvailable: true, items: [] } })
  const { page, close } = await open("traffic", { clock: true, width: WIDE })
  try {
    await button(page, "Record").click()
    await line(page).getByText("Waiting for new connections…").waitFor()
    const t0 = Date.now()
    const hit = (slot, network, times, at, rest = {}) => { for (let i = 0; i < times; i++) daemon.recordHit({ slot, network, destination: "203.0.113.8:443", at: at + i, ...rest }) }
    hit("appletv", "tcp", 3, t0 + 1_000)
    hit("laptop", "tcp", 1, t0 + 3_000)
    hit("socks", "udp", 2, t0 + 2_000, { up: 1_000, down: 4_000_000 })
    await poll(page)
    await until(async () => (await rows(page).count()) === 3, "three rows")
    await until(async () => (await meta(page).innerText()) === "1 destination", "one destination across three connections")
    const sources = () => page.locator("[data-slot=traffic-row] td:nth-child(1)").allInnerTexts()
    const sorted = (column) => page.locator("th", { has: page.locator(`[data-sort=${column}]`) }).getAttribute("aria-sort")

    assert.equal(await sorted("lastSeen"), "descending", "newest first by default")
    assert.deepEqual(await sources(), ["Work laptop", "Laptop proxy", "Apple TV"])
    await page.locator("th [data-sort=lastSeen]").click()
    assert.deepEqual(await sources(), ["Apple TV", "Laptop proxy", "Work laptop"])

    await page.locator("th [data-sort=destination]").click()
    assert.equal(await sorted("destination"), "ascending")
    assert.equal(await sorted("lastSeen"), null, "inactive headers omit aria-sort")
    assert.deepEqual(await sources(), ["Apple TV", "Laptop proxy", "Work laptop"], "ties on destination break by displayed connection name")

    await page.locator("th [data-sort=hits]").click()
    assert.deepEqual(await sources(), ["Apple TV", "Laptop proxy", "Work laptop"], "most hits first")
    await page.locator("th [data-sort=hits]").click()
    assert.deepEqual(await sources(), ["Work laptop", "Laptop proxy", "Apple TV"])

    await page.locator("th [data-sort=transferred]").click()
    assert.equal((await sources())[0], "Laptop proxy", "only a LAN proxy carries counted bytes, and unknown sorts last")
    assert.match(await row(page, "203.0.113.8:443").filter({ hasText: "Laptop proxy" }).innerText(), /7\.6 MB/, "two opens of 4 MB each")

    await page.locator("th [data-sort=lastSeen]").click()
    assert.deepEqual(await sources(), ["Work laptop", "Laptop proxy", "Apple TV"])
    await rows(page).first().getByRole("button", { name: /^Copy / }).focus()
    daemon.recordHit({ slot: "eu", destination: "newest.example:443", at: Date.now() + 10_000 })
    await poll(page)
    await until(async () => (await rows(page).count()) === 4, "the new row arrives")
    assert.match(await rows(page).last().innerText(), /newest\.example/, "a row that arrives while the table has focus waits at the end")
    await trafficSearch(page).focus()
    await until(async () => /newest\.example/.test(await rows(page).first().innerText()), "re-ranked once focus leaves")

    await trafficSearch(page).fill("newest")
    await until(async () => (await rows(page).count()) === 1, "a search narrows the rows")
    await until(async () => (await meta(page).innerText()) === "1 of 2 destinations", "and the count, of the recording's")
    await trafficSearch(page).fill("nothing.example")
    await line(page).getByText("No match").waitFor()
    assert.equal(page.url().includes("nothing"), false, "a search never stands in the address")
    await line(page).getByRole("button", { name: "Clear search", exact: true }).click()
    await until(async () => (await rows(page).count()) === 4, "every row back")
  } finally { await close() }
})

test("A picked connection stays in the address and narrows a recording of every connection live, before, during and after it", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic?slot=gone")
  try {
    await line(page).getByText("Press Record to capture new connections.").waitFor()
    await until(() => !page.url().includes("slot="), "an unknown connection dropped from the address")
    await choose(page, "slot:socks")
    await until(() => page.url().endsWith("/traffic?slot=socks"), "the connection kept in the address")
    assert.equal(await chipText(page), "Laptop proxy")
    assert.equal(await meta(page).innerText(), "0 destinations", "the meta strip holds the one count")
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    assert.equal(JSON.parse(presses("start")[0].body).slot, "", "a recording is always of every connection")
    assert.equal(await picker(page).isDisabled(), false, "and the picker stays free while it runs")
    daemon.recordHit({ slot: "appletv", destination: "elsewhere.example:443" })
    daemon.recordHit({ slot: "socks", network: "udp", destination: "video.example.com:443" })
    await row(page, "video.example.com:443").waitFor()
    assert.equal(await rows(page).count(), 1, "only the chosen connection")
    await until(async () => (await meta(page).innerText()) === "1 of 2 destinations", "the share of the recording shown")
    assert.equal(await page.locator("thead").getByText("Connection", { exact: true }).count(), 0, "no connection column for one connection")

    await removeFilter(page, "Connection").click()
    await until(() => page.url().endsWith("/traffic"), "every connection, out of the address")
    await row(page, "elsewhere.example:443").waitFor()
    assert.equal(await rows(page).count(), 2, "what the other connection opened was recorded all along")
    assert.equal(await meta(page).innerText(), "2 destinations")

    await button(page, "Stop").click()
    await button(page, "Record").waitFor()
    await choose(page, "slot:appletv")
    await until(() => page.url().endsWith("/traffic?slot=appletv"), "picked again after Stop")
    await until(async () => /^1 of 2 destinations · Stopped at \d\d:\d\d:\d\d$/.test(await meta(page).innerText()), "a stopped recording narrows too")
    assert.equal(await rows(page).count(), 1)
    await row(page, "elsewhere.example:443").waitFor()
  } finally { await close() }
})

test("A deep link picks the connection filter without fixing what Record records", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic?slot=eu")
  try {
    await until(async () => (await chipText(page)) === "EU", "the linked connection picked")
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    assert.equal(JSON.parse(presses("start")[0].body).slot, "")
    assert.equal(page.url().endsWith("/traffic?slot=eu"), true)
  } finally { await close() }
})

/** The LAN devices the client checks hear from, as UniFi names them; one it has no name for. */
const MACBOOK = { clientIP: "192.168.1.14", clientName: "MacBook Pro" }
const IPHONE = { clientIP: "192.168.1.31", clientName: "iPhone" }
const APPLE_TV = { clientIP: "192.168.1.23", clientName: "Apple TV" }
const UNNAMED = { clientIP: "192.168.1.88", clientName: "" }
const DNS = "198.51.100.53:53"
const FILES = "files.example.net:443"
/** Hits from several devices: two on the EU VPN Client's DNS, one each through the LAN proxy to one host, a device that shares its
 * connection's name, one on EU whose device is unknown, and UniFi OS's own. */
function hitFromDevices() {
  const at = Date.now()
  daemon.recordHit({ slot: "eu", network: "udp", destination: DNS, at: at + 1, ...MACBOOK })
  daemon.recordHit({ slot: "eu", network: "udp", destination: DNS, at: at + 2, ...MACBOOK })
  daemon.recordHit({ slot: "eu", network: "udp", destination: DNS, at: at + 3, ...IPHONE })
  daemon.recordHit({ slot: "eu", destination: "unknown.example:443", at: at + 4 })
  daemon.recordHit({ slot: "socks", destination: FILES, at: at + 5, up: 300, down: 2_048, ...MACBOOK })
  daemon.recordHit({ slot: "socks", destination: FILES, at: at + 6, up: 300, down: 2_048, ...MACBOOK })
  daemon.recordHit({ slot: "socks", destination: FILES, at: at + 7, up: 100, down: 512, ...UNNAMED })
  daemon.recordHit({ slot: "appletv", destination: "cdn.video.example:443", at: at + 8, ...APPLE_TV })
  /* UniFi OS's own traffic has no LAN client, whatever reaches the recorder. */
  daemon.recordHit({ slot: "gateway", destination: "fw-update.example.com:443", at: at + 9, clientIP: "192.168.1.1", clientName: "Gateway" })
}
/** Each row's cells' words, in the order shown. */
const table = (page) => rows(page).evaluateAll((trs) => trs.map((tr) => [...tr.cells].map((td) => td.innerText.trim())))
/** The rows to `destination` with who each came from, in column 1 (Source / Client / Connection). */
const whoAt = async (page, destination) => (await table(page)).filter((cells) => cells[1].startsWith(destination)).map((cells) => cells[0])

test("Each LAN device's connections are their own rows, named as UniFi names them, else by address, never naming a connection twice, and a search finds them by name or address", async () => {
  seedDemo(daemon)
  daemon.set({ activity: { tcpAvailable: true, items: [{ slot: "socks", network: "tcp", destination: FILES, clientIP: MACBOOK.clientIP, flows: 2 }] } })
  const { page, close } = await open("traffic", { clock: true, width: WIDE })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    const started = reads().length
    hitFromDevices()
    await page.clock.fastForward(600)
    await until(() => reads().length > started && reads().every((r) => r.status !== 0), "the first read comes half a second after Record")
    await until(async () => (await rows(page).count()) === 7, "a row for each device's destination")
    const first = reads().length
    await page.clock.fastForward(1_000)
    await page.waitForTimeout(100)
    assert.equal(reads().length, first, "then every two seconds")
    await poll(page, 1_100)

    assert.deepEqual((await whoAt(page, DNS)).toSorted(), ["MacBook Pro\nEU", "iPhone\nEU"], "two devices on one destination: two rows, the device first and its connection under it")
    assert.deepEqual((await whoAt(page, FILES)).toSorted(), ["192.168.1.88\nLaptop proxy", "MacBook Pro\nLaptop proxy"], "a device UniFi has no name for by its address")
    assert.deepEqual(await whoAt(page, "cdn.video.example:443"), ["Apple TV\n192.168.1.23"], "a device named as its connection once, its address under it")
    assert.deepEqual(await whoAt(page, "unknown.example:443"), ["EU"], "an unknown device: the connection alone")
    assert.deepEqual(await whoAt(page, "fw-update.example.com:443"), ["UniFi OS"], "UniFi OS's own traffic: the connection alone")
    assert.equal(await page.locator("[data-slot=traffic-row] td:nth-child(1) span[title='192.168.1.14']").first().innerText(), "MacBook Pro", "a named device's address on hover")
    const { rest, hovered } = await underPointer(page, rows(page).first(), { position: { x: 4, y: 4 } })
    assert.equal(hovered, rest, "a row that opens nothing is the same under the pointer")

    const rowsAt = (destination) => table(page).then((all) => all.filter((cells) => cells[1].startsWith(destination)))
    const counts = Object.fromEntries((await rowsAt(DNS)).map((cells) => [cells[0].split("\n")[0], cells[3]]))
    assert.deepEqual(counts, { "MacBook Pro": "2", iPhone: "1" }, "each device's own hits")
    const files = Object.fromEntries((await rowsAt(FILES)).map((cells) => [cells[0].split("\n")[0], cells]))
    assert.equal(files["MacBook Pro"][3], "2", "Hits shows a plain count")
    assert.equal(files["MacBook Pro"][5], "4.6 KB", "total bytes in a single line")
    assert.equal(files["192.168.1.88"][3], "1")
    assert.equal(files["192.168.1.88"][5], "612 B")
    await row(page, FILES).filter({ hasText: "MacBook Pro" }).locator("[data-slot=transferred-total]").click()
    await page.locator("[role=tooltip]").filter({ hasText: "Received" }).filter({ hasText: "4.0 KB" }).filter({ hasText: "600 B" }).waitFor()
    await page.keyboard.press("Escape")
    const recorded = daemon.recording()
    const answer = [...recorded.rows.values()].filter((r) => r.destination === DNS).map((r) => [r.clientIP, r.hits]).toSorted()
    assert.deepEqual(answer, [["192.168.1.14", 2], ["192.168.1.31", 1]], "the daemon keeps one row per client")

    await page.locator("th [data-sort=source]").click()
    const order = (await table(page)).map((cells) => cells[0].replace("\n", " · "))
    assert.deepEqual(order, ["192.168.1.88 · Laptop proxy", "Apple TV · 192.168.1.23", "EU", "iPhone · EU", "MacBook Pro · EU", "MacBook Pro · Laptop proxy", "UniFi OS"],
      "by visible source label, then by connection")

    const search = trafficSearch(page)
    assert.equal(await search.getAttribute("placeholder"), "Search")
    await search.fill("  MACbook   files.example   proxy ")
    await until(async () => (await rows(page).count()) === 1, "all words must match the same row")
    assert.deepEqual(await whoAt(page, FILES), ["MacBook Pro\nLaptop proxy"])
    await search.fill("iphone files.example")
    await line(page).getByText("No match", { exact: true }).waitFor()
    await search.fill("iphone")
    await until(async () => (await whoAt(page, DNS)).join() === "iPhone\nEU" && (await rows(page).count()) === 1, "a search finds a device by its name")
    await search.fill("192.168.1.88")
    await until(async () => (await whoAt(page, FILES)).join() === "192.168.1.88\nLaptop proxy" && (await rows(page).count()) === 1, "and by its address")
    await search.fill("192.168.1.23")
    await until(async () => (await whoAt(page, "cdn.video.example:443")).length === 1 && (await rows(page).count()) === 1, "where its address is only under its name too")
    assert.equal(page.url().includes("192"), false, "a search never stands in the address")
  } finally { await close() }
})

test("One connection's table shows each row's client alone, by name over its address, by address, or a dash, sorted with the unknown last; UniFi OS's has no client column", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true, width: WIDE })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    hitFromDevices()
    await poll(page)
    await until(async () => (await rows(page).count()) === 7, "every device's rows")
    await button(page, "Stop").click()
    await button(page, "Record").waitFor()
    const pick = async (name, slot) => {
      await choose(page, `slot:${slot}`)
      await until(() => page.url().endsWith(`/traffic?slot=${slot}`), `${name} picked`)
    }
    const clients = async () => (await table(page)).map((cells) => cells[0])

    await pick("EU", "eu")
    await until(async () => (await rows(page).count()) === 3, "EU's rows")
    assert.deepEqual(await heads(page), ["Client", "Destination", "Exit", "Hits", "Last seen", "Transferred"])
    assert.deepEqual(await whoAt(page, "unknown.example:443"), ["—"], "an unknown client is a quiet dash")
    assert.ok((await clients()).every((who) => !/\bEU\b/.test(who)), "never the connection's name again")
    await page.locator("th [data-sort=source]").click()
    assert.equal(await page.locator("th", { has: page.locator("[data-sort=source]") }).getAttribute("aria-sort"), "ascending")
    assert.deepEqual(await clients(), ["iPhone\n192.168.1.31", "MacBook Pro\n192.168.1.14", "—"], "by client, the unknown last")
    await page.locator("th [data-sort=source]").click()
    assert.deepEqual(await clients(), ["MacBook Pro\n192.168.1.14", "iPhone\n192.168.1.31", "—"], "and last the other way too")

    await pick("Laptop proxy", "socks")
    await until(async () => (await rows(page).count()) === 2, "the proxy's rows")
    assert.deepEqual((await clients()).toSorted(), ["192.168.1.88", "MacBook Pro\n192.168.1.14"], "a client UniFi has no name for, by address alone")

    await pick("Apple TV", "appletv")
    await until(async () => (await rows(page).count()) === 1, "Apple TV's row")
    assert.deepEqual(await clients(), ["Apple TV\n192.168.1.23"])

    await page.setViewportSize({ width: 1100, height: 800 })
    await until(async () => !(await heads(page)).includes("Client") && (await heads(page)).includes("Exit"), "Client folds under Destination at a middle width while Exit stays pure")
    assert.match((await table(page))[0][0], /\nApple TV\n192\.168\.1\.23$/, "the client under Destination")
    await page.setViewportSize({ width: 704, height: 800 })
    await until(async () => (await heads(page)).length === 4, "Exit also folds under Destination")
    assert.match((await table(page))[0][0], /\nApple TV\n192\.168\.1\.23\n/)
    await page.setViewportSize({ width: WIDE, height: 900 })

    await pick("UniFi OS", "gateway")
    await until(async () => (await rows(page).count()) === 1, "UniFi OS's row")
    assert.deepEqual(await heads(page), ["Destination", "Exit", "Hits", "Last seen", "Transferred"], "UniFi OS has no LAN clients to show")
    await page.setViewportSize({ width: 704, height: 800 })
    await until(async () => !(await heads(page)).includes("Exit"), "the exit under the destination")
    assert.equal((await table(page))[0][0], "fw-update.example.com:443\nTCP\n—", "the unknown exit folds under the destination, with no client or applied server")
  } finally { await close() }
})

for (const engine of ENGINES) test(`Traffic adds and edits chips after the fixed search field in ${engine}`, engineTag(engine), async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { engine, width: WIDE })
  const search = opened(page).locator("[cmdk-input]")
  const destinations = filters(page).locator("[data-slot=input-group]")
  const focused = (control) => until(() => control.evaluate((el) => el === document.activeElement), "focus on the expected control")
  try {
    const initial = await destinations.boundingBox()
    assert.equal(initial.width, 224, "same search width as Servers on wide screens")
    assert.equal(await picker(page).locator("svg.lucide-list-filter").count(), 1)
    await picker(page).press("Enter")
    await search.fill("Laptop proxy")
    await search.press("Enter")
    await opened(page).waitFor({ state: "detached" })
    await focused(picker(page))
    assert.deepEqual(await chips(page), ["Laptop proxy"])
    await picker(page).press("Enter")
    assert.equal(await tab(page, "Client").getAttribute("aria-selected"), "true", "offer the remaining filter")
    await option(page, "client:192.168.1.14").waitFor()
    await search.fill("MacBook Pro")
    await search.press("Enter")
    await opened(page).waitFor({ state: "detached" })
    assert.deepEqual(await chips(page), ["Laptop proxy", "MacBook Pro"])
    const controls = [destinations, picker(page), ...await filters(page).locator("[data-slot=button-group]").all(), recorderButton(page), button(page, "Clear"), closeButton(page)]
    const boxes = await Promise.all(controls.map((el) => el.boundingBox()))
    assert.equal(boxes[0].x, initial.x, "chips leave search in place")
    assert.equal(boxes[0].width, initial.width)
    for (const [i, box] of boxes.entries()) {
      assert.ok(Math.abs(box.y - boxes[0].y) < box.height / 2, "one toolbar row")
      if (i) assert.ok(box.x >= boxes[i - 1].x + boxes[i - 1].width, "search, Filter, chips, recording controls")
    }
    await button(page, "Edit Connection filter, Laptop proxy").press("Enter")
    assert.equal(await opened(page).getByRole("tab").count(), 0)
    assert.equal(await option(page, "slot:socks").getAttribute("data-current"), "true")
    assert.equal(await opened(page).locator("[data-pick] [class*=lucide-circle]").count(), 0)
    assert.equal(requests("GET", "api/unifi/clients").length, 1)
    await option(page, "slot:eu").click()
    await opened(page).waitFor({ state: "detached" })
    assert.deepEqual(await chips(page), ["EU", "MacBook Pro"])
    await removeFilter(page, "Connection").press("Enter")
    await focused(button(page, "Edit Client filter, MacBook Pro"))
    await removeFilter(page, "Client").press("Enter")
    await focused(picker(page))
    assert.deepEqual(await chips(page), [])
  } finally { await close() }
})

test("At 1280 px search gives the Russian recording timer room beside both filters", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { width: 1280, locale: "ru-RU" })
  const words = { picker: "Фильтр", connection: "Подключение", client: "Клиент" }
  try {
    await choose(page, "slot:socks", words)
    await choose(page, "client:192.168.1.14", words)
    const search = filters(page).locator("[data-slot=input-group]")
    const idle = await search.boundingBox()
    await button(page, "Записать").click()
    await button(page, "Стоп").waitFor()
    const recording = await search.boundingBox()
    assert.equal(recording.x, idle.x)
    assert.ok(recording.width >= 184 && recording.width < idle.width, "search shrinks before controls wrap")
    const last = await filters(page).locator("[data-control=close-connections]").boundingBox()
    const bar = await filters(page).boundingBox()
    assert.ok(Math.abs(last.y - recording.y) < recording.height / 2, "Close connections stays on the first row")
    assert.ok(Math.abs(last.x + last.width - bar.x - bar.width) <= 1, "actions stay at the right edge")
  } finally { await close() }
})

test("Traffic's actions share Search's line where they fit, Close connections the first to drop, and a phone gives them their own", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { width: 850 })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    const parts = { Search: filters(page).locator("[data-slot=input-group]"), Filter: picker(page), Stop: recorderButton(page), Clear: button(page, "Clear"), "Close connections": closeButton(page) }
    for (const [width, lines] of [
      [850, ["Search · Filter · Stop · Clear · Close connections"]],
      [768, ["Search · Filter · Stop · Clear", "Close connections"]],
      [390, ["Search · Filter", "Stop · Clear · Close connections"]],
    ]) {
      await page.setViewportSize({ width, height: 800 })
      assert.deepEqual(await linesOf(parts), lines, `${width} px`)
      const [bar, last] = [await filters(page).boundingBox(), await closeButton(page).boundingBox()]
      assert.ok(Math.abs(last.x + last.width - bar.x - bar.width) <= 1, `${width} px: the actions end at the right edge`)
    }
  } finally { await close() }
})

test("Client inventory and a connection scope Close connections before the first hit", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true, width: WIDE })
  try {
    await openTab(page, "Client")
    await option(page, "client:192.168.20.9").waitFor()
    assert.equal(await optionText(page, "client:192.168.20.9"), "Kitchen speaker 192.168.20.9", "dynamic inventory before Record")
    await option(page, "client:192.168.1.14").click()
    await choose(page, "slot:socks")
    assert.deepEqual(await chips(page), ["Laptop proxy", "MacBook Pro"])
    assert.ok(page.url().endsWith("/traffic?slot=socks"))
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    await line(page).getByText(/Close connections to capture retries/).waitFor()
    await openAsk(page)
    assert.equal(await desc(page), "Disconnects MacBook Pro (192.168.1.14) on Laptop proxy.")
    await confirm(page).click()
    await answered(page)
    assert.deepEqual(closes(), [{ id: "socks", body: { clientIP: MACBOOK.clientIP } }])
    hitFromDevices()
    await poll(page)
    await row(page, FILES).waitFor()
    assert.equal(await rows(page).count(), 1)
    const own = ["Destination", "Exit", "Hits", "Last seen", "Transferred"]
    assert.deepEqual(await heads(page), own, "both parts of the source are already selected")
    await button(page, "Edit Connection filter, Laptop proxy").click()
    assert.equal(await optionText(page, "slot:eu"), "EU 1", "only the selected client's count")
    await button(page, "Edit Client filter, MacBook Pro").click()
    assert.equal(await optionText(page, "client:192.168.1.14"), "MacBook Pro 192.168.1.14 1", "only the selected connection's count")
    await page.keyboard.press("Escape")
    await removeFilter(page, "Connection").click()
    await button(page, "Edit Client filter, MacBook Pro").click()
    assert.equal(await optionText(page, "client:192.168.1.14"), "MacBook Pro 192.168.1.14 2", "reset counts every connection again")
    await page.keyboard.press("Escape")
    assert.equal(await chipText(page), "MacBook Pro")
    await choose(page, "slot:socks")
    await removeFilter(page, "Client").click()
    await removeFilter(page, "Connection").click()
    assert.deepEqual(await chips(page), [])
    assert.ok(page.url().endsWith("/traffic"))
  } finally { await close() }
})

test("Connection and Client narrow each other independently and both survive Clear", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true, width: WIDE })
  try {
    const own = ["Destination", "Exit", "Hits", "Last seen", "Transferred"]
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    hitFromDevices()
    await poll(page)
    await until(async () => (await rows(page).count()) === 7, "every device's rows")
    await picker(page).click()
    assert.equal(await optionText(page, "slot:gateway"), "UniFi OS 1")
    assert.equal(await optionText(page, "slot:eu"), "EU 2")
    assert.equal(await optionText(page, "slot:nas"), "NAS SSH")
    await opened(page).locator("[cmdk-input]").fill("laptop proxy")
    assert.deepEqual(await optionIds(page), ["slot:socks"])
    await tab(page, "Client").click()
    const search = opened(page).getByPlaceholder("Search clients or enter IPv4…")
    assert.equal(await search.inputValue(), "", "changing filter tabs clears the prior search")
    await option(page, "client:192.168.20.9").waitFor()
    const clientIds = async () => (await optionIds(page)).filter((id) => id.startsWith("client:"))
    assert.deepEqual((await clientIds()).slice(0, 4), ["client:192.168.1.14", "client:192.168.1.88", "client:192.168.1.23", "client:192.168.1.31"])
    assert.equal(await optionText(page, "client:192.168.1.14"), "MacBook Pro 192.168.1.14 2", "one MacBook across EU and the LAN proxy")
    assert.equal(await optionText(page, "client:192.168.1.88"), "192.168.1.88 1")
    await search.fill("macbook")
    assert.deepEqual(await optionIds(page), ["client:192.168.1.14"])
    await search.fill("192.168.1.88")
    assert.deepEqual(await optionIds(page), ["client:192.168.1.88"])
    await search.fill("")

    /* Counts that arrive while it is open move no row. */
    const before = await optionIds(page)
    for (let i = 0; i < 4; i++) daemon.recordHit({ slot: "socks", destination: `burst-${i}.example:443`, ...IPHONE })
    await poll(page)
    await until(async () => (await optionText(page, "client:192.168.1.31")) === "iPhone 192.168.1.31 5", "the iPhone's new count arrives")
    assert.deepEqual(await optionIds(page), before, "the rows hold their order while the picker is open")
    await page.keyboard.press("Escape")
    await opened(page).waitFor({ state: "detached" })
    await openTab(page, "Client")
    await option(page, "client:192.168.1.31").waitFor()
    assert.deepEqual((await clientIds()).slice(0, 4), ["client:192.168.1.31", "client:192.168.1.14", "client:192.168.1.88", "client:192.168.1.23"], "opened again, the most destinations first")
    await option(page, "client:192.168.1.14").click()
    await until(async () => (await rows(page).count()) === 2, "the MacBook's rows")
    assert.equal(await chipText(page), "MacBook Pro")
    assert.equal(await filters(page).locator("svg.lucide-monitor-smartphone").count(), 1, "a device's mark")
    assert.ok(page.url().endsWith("/traffic"), "a client never stands in the address")
    assert.deepEqual(await heads(page), ["Connection", "Destination", "Exit", "Hits", "Last seen", "Transferred"], "its connections in column 1")
    assert.deepEqual(await whoAt(page, DNS), ["EU"], "the device's name never repeated on its rows")
    assert.deepEqual(await whoAt(page, FILES), ["Laptop proxy"])
    assert.equal(await meta(page).innerText(), "2 of 9 destinations")

    await choose(page, "slot:gateway")
    await line(page).getByText(/UniFi OS traffic comes from the gateway/).waitFor()
    assert.equal(await closeButton(page).getAttribute("aria-disabled"), "true")
    await removeFilter(page, "Client").click()
    await until(async () => (await rows(page).count()) === 1, "UniFi OS's own row")
    assert.equal(await chipText(page), "UniFi OS")
    assert.deepEqual(await heads(page), own, "UniFi OS's rows share their source: no column to say it")

    await choose(page, "slot:eu")
    assert.deepEqual(await heads(page), ["Client", "Destination", "Exit", "Hits", "Last seen", "Transferred"], "one connection names each row's client")
    await until(async () => (await rows(page).count()) === 3, "EU's rows")
    assert.deepEqual(await whoAt(page, "unknown.example:443"), ["—"], "a row with no client stands under its connection, its client a dash")
    await removeFilter(page, "Connection").click()
    await until(async () => (await rows(page).count()) === 11, "every row again")
    assert.deepEqual(await heads(page), ["Source", "Destination", "Exit", "Hits", "Last seen", "Transferred"], "Source, Destination, and Exit flow left to right")
    assert.deepEqual(await whoAt(page, "unknown.example:443"), ["EU"], "and under every row, by its connection alone")
    assert.equal(await rows(page).locator("td").evaluateAll((tds) => tds.every((td) => getComputedStyle(td).verticalAlign === "middle")), true, "every cell sits in its row's middle")

    await choose(page, "client:192.168.1.31")
    await until(async () => (await rows(page).count()) === 5, "the iPhone's rows")
    await choose(page, "slot:eu")
    await button(page, "Clear").click()
    await line(page).getByText(/Close connections to capture retries/).waitFor()
    assert.deepEqual(await chips(page), ["EU", "iPhone"])
    hitFromDevices()
    await poll(page)
    await row(page, DNS).waitFor()
    assert.equal(await rows(page).count(), 1)
    await button(page, "Stop").click()
    await button(page, "Record").waitFor()
    await button(page, "Clear").click()
    await line(page).getByText("Press Record to capture new connections.").waitFor()
    assert.deepEqual(await chips(page), ["EU", "iPhone"])
  } finally { await close() }
})

test("Inventory failures leave manual entry and recorded clients available during Retry", async () => {
  seedDemo(daemon)
  daemon.set({ readFails: { "api/unifi/clients": 1 } })
  const { page, close } = await open("traffic", { clock: true })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    daemon.recordHit({ slot: "socks", clientIP: "192.168.1.95", destination: FILES })
    await poll(page)
    await row(page, FILES).waitFor()
    await openTab(page, "Client")
    const retry = opened(page).getByRole("button", { name: "Retry" })
    await retry.waitFor()
    await option(page, "client:192.168.1.95").waitFor()
    const search = opened(page).locator("[cmdk-input]")
    await search.fill("192.168.1.96")
    await option(page, "client:192.168.1.96").waitFor()
    await search.fill("")
    await retry.click()
    await option(page, "client:192.168.20.9").waitFor()
    await option(page, "client:192.168.1.95").click()
    assert.equal(await chipText(page), "192.168.1.95")
  } finally { await close() }
})

test("Without a key a typed IPv4 selects exactly that client, alongside recorded devices", async () => {
  seedDemo(daemon)
  daemon.set({ unifiTrouble: "noKey", unifiAcceptedAt: null })
  const { page, close } = await open("traffic", { clock: true })
  try {
    await openTab(page, "Client")
    const input = opened(page).locator("[cmdk-input]")
    const hint = opened(page).locator("[data-slot=clients-hint]")
    assert.equal(await hint.innerText(), "Press Record to capture active clients.")
    assert.equal(await hint.locator("svg.lucide-monitor-smartphone").count(), 1)
    assert.ok((await hint.boundingBox()).height >= 44, "the empty client message has room above and below")
    assert.equal(await opened(page).locator("[data-slot=menu-footer]").count(), 0)
    await input.fill("192.168.1.256")
    assert.equal(await hint.count(), 0)
    assert.deepEqual(await optionIds(page), [])
    await input.fill("192.168.1.1")
    await input.press("Enter")
    await until(async () => (await chipText(page)) === "192.168.1.1", "manual IP before Record")
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    await line(page).getByText(/Use Close connections to capture retries/).waitFor()
    await enabled(page)
    await openTab(page, "Client")
    assert.equal(await hint.innerText(), "Waiting for client traffic…")
    assert.equal(await hint.locator("svg.lucide-monitor-smartphone").count(), 1)
    hitFromDevices()
    daemon.recordHit({ slot: "socks", clientIP: "192.168.1.1", destination: "manual.example:80" })
    await poll(page)
    await row(page, "manual.example:80").waitFor()
    assert.equal(await rows(page).count(), 1)
    await option(page, "client:192.168.1.14").waitFor()
    assert.equal(await hint.count(), 0)
    await input.fill("192.168.1.1")
    await input.press("Enter")
    await opened(page).waitFor({ state: "detached" })
    assert.equal(await chipText(page), "192.168.1.1")
    assert.equal(await rows(page).count(), 1)
    assert.equal(requests("GET", "api/unifi/clients").length, 0)
    assert.ok(page.url().endsWith("/traffic"))
  } finally { await close() }
})

test("A Network explains native Direct coverage while idle, waiting and showing rows", async () => {
  seedDemo(daemon)
  daemon.changeSlot("dns", { exit: { kind: "direct" }, status: "direct" })
  const { page, close } = await open("traffic?slot=dns", { clock: true })
  try {
    const direct = line(page).getByText("Direct traffic stays on UniFi and isn’t recorded.")
    await direct.waitFor()
    await blocked(page, "Direct traffic stays on UniFi — nothing to close")
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    await direct.waitFor()
    assert.doesNotMatch(await line(page).innerText(), /Waiting/)
    daemon.changeSlot("dns", { exit: { kind: "route", route: "household" } })
    const note = page.getByText("Connections that go directly through UniFi aren’t recorded.")
    await note.waitFor()
    daemon.recordHit({ slot: "dns", destination: "www.youtube.com:443", rule: "d2", exit: { kind: "server", server: "de" } })
    await poll(page)
    await row(page, "www.youtube.com:443").waitFor()
    assert.equal(await note.isVisible(), true)
    // A non-Direct default with a Direct IP rule still has native Direct bypass traffic.
    const routes = new Map(daemon.routes().map((r) => [r.id, r]))
    const household = routes.get("household")
    routes.set("household", {
      ...household,
      default: { kind: "server", server: "l-fra" },
      rules: [{ id: "d1", inline: ["10.0.0.0/8"], refs: [], exit: { kind: "direct" }, domains: 0, ips: 1 }],
    })
    daemon.set({ routes })
    await poll(page)
    assert.equal(await note.isVisible(), true)
    // Stopping with a filter that hides recorded rows offers Clear filters instead of "No connections recorded".
    await button(page, "Stop").click()
    await button(page, "Record").waitFor()
    await choose(page, "slot:eu")
    await line(page).getByRole("button", { name: "Clear filters" }).waitFor()
    await line(page).getByRole("button", { name: "Clear filters" }).click()
    await row(page, "www.youtube.com:443").waitFor()
    await note.waitFor({ state: "hidden" })
  } finally { await close() }
})

test("On a phone the picker opens over the page under a finger and one tap isolates a device, at 390 and 320 px", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true, width: 390, height: 844, touch: true })
  try {
    await line(page).getByText("Press Record to capture new connections.").waitFor()
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    hitFromDevices()
    await poll(page)
    await until(async () => (await rows(page).count()) === 7, "every device's rows")
    await choose(page, "client:192.168.1.14")
    await until(async () => (await rows(page).count()) === 2, "one tap isolates the MacBook")
    assert.equal(await meta(page).innerText(), "2 of 5 destinations")
    const flat = () => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
    assert.equal(await flat(), true, "the page never scrolls sideways")

    await page.setViewportSize({ width: 320, height: 568 })
    await button(page, "Edit Client filter, MacBook Pro").tap()
    await opened(page).evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
    const box = await opened(page).boundingBox()
    assert.ok(box && box.x >= 0 && box.x + box.width <= 320, "the popover fits the screen")
    for (const value of ["client:192.168.1.31", "client:192.168.1.14"]) {
      const row = await option(page, value).boundingBox()
      assert.ok(row && row.height >= 44, `${value} is a finger's height: ${row?.height}`)
    }
    await option(page, "client:192.168.1.31").click()
    await until(async () => (await rows(page).count()) === 1, "and the iPhone, at 320 px")
    assert.equal(await chipText(page), "iPhone")
    assert.equal(await meta(page).innerText(), "1 of 5 destinations")
    await picker(page).tap()
    await option(page, "slot:socks").tap()
    await opened(page).waitFor({ state: "detached" })
    assert.deepEqual(await chips(page), ["Laptop proxy", "iPhone"])
    assert.equal(await flat(), true, "both chips fit a 320 px phone")
    assert.ok((await trafficSearch(page).boundingBox()).width >= 150, "search wraps with room to type")
    await removeFilter(page, "Client").tap()
    assert.deepEqual(await chips(page), ["Laptop proxy"])
    assert.equal(await flat(), true)
  } finally { await close() }
})

test("Recording troubles are told honestly: lost events, a core restart and the row limit", async () => {
  seedDemo(daemon)
  daemon.set({ activity: { tcpAvailable: false, items: [] } })
  const { page, close } = await open("traffic", { clock: true })
  try {
    await button(page, "Record").click()
    daemon.recordTrouble({ dropped: 12 })
    await poll(page)
    await page.getByText("Some events were lost under heavy load: 12.").waitFor()
    daemon.recordTrouble({ interrupted: true })
    await poll(page)
    await page.getByText("Recording stopped because the proxy core restarted.").waitFor()
    await until(async () => /^0 destinations · Stopped at /.test(await meta(page).innerText()), "an interrupted recording is stopped")
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    assert.equal(await page.getByText(/proxy core restarted/).count(), 0, "a new recording starts clean")
    daemon.recordTrouble({ capped: true })
    await poll(page)
    await page.getByText("Recording stopped at the limit of 4,096 rows.").waitFor()
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    daemon.recordHit({ slot: "appletv", destination: "203.0.113.8:443" })
    daemon.recording().expiresAt = new Date(0).toISOString()
    await poll(page)
    await page.getByText("Recording stopped at the limit of 10 minutes.", { exact: true }).waitFor()
    await row(page, "203.0.113.8:443").waitFor()
    await until(async () => /^1 destination · Stopped at /.test(await meta(page).innerText()), "a recording at its limit is stopped, its rows kept")
  } finally { await close() }
})

test("A recording the gateway lost keeps its rows as a stopped one and says so, and a Record refused while another tab records takes none away", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    for (let i = 1; i <= 40; i++) daemon.recordHit({ slot: "appletv", destination: `203.0.113.${i}:443` })
    await poll(page)
    await until(async () => (await rows(page).count()) === 40, "forty rows")
    /* As after a restart, or a sleep longer than the daemon waits for the tab's reads: it has no recording of this tab's. */
    daemon.recordElsewhere(false)
    await poll(page)
    await page.getByText("Recording was interrupted, so later connections are missing.", { exact: true }).waitFor()
    assert.equal(await rows(page).count(), 40, "every row stays")
    assert.match(await meta(page).innerText(), /^40 destinations · Stopped at \d/)
    const before = reads().length
    await page.clock.fastForward(20_000)
    await page.waitForTimeout(200)
    assert.equal(reads().length, before, "stopped, it reads no more")

    daemon.recordElsewhere()
    await button(page, "Record").click()
    await toast(page, "another tab").waitFor()
    assert.equal(await rows(page).count(), 40, "the refused Record leaves them")
    assert.match(await meta(page).innerText(), /Stopped at/)

    daemon.recordElsewhere(false)
    await button(page, "Clear").click()
    await line(page).getByText("Press Record to capture new connections.", { exact: true }).waitFor()
    assert.equal(await page.getByText(/Recording was interrupted/).count(), 0, "cleared, nothing is left to say")
    assert.equal(await page.locator("[data-sonner-toast]").filter({ hasText: "Clear" }).count(), 0, "a Clear of what the gateway no longer has fails at nothing")
  } finally { await close() }
})

for (const engine of ENGINES) test(`A page reloaded while it records lets go of the recording, so Record works again at once (${engine})`, engineTag(engine), async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { engine })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    await page.reload()
    await line(page).getByText("Press Record to capture new connections.", { exact: true }).waitFor()
    await until(async () => (await meta(page).innerText()) === "0 destinations", "no other tab's recording in the way")
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    assert.equal(presses("start").every((r) => r.status === 200), true)
  } finally { await close() }
})

test("A row keeps its element and the keys as its destination's address becomes known, and rows rank again once the control with the keys is gone", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true, width: WIDE })
  const at = Date.now()
  const hit = (n, after, rest = {}) => daemon.recordHit({ slot: "appletv", destination: `host-${n}.example:443`, exit: { kind: "server", server: "de" }, at: at + after, ...rest })
  const order = () => rows(page).locator("bdi.font-medium").allInnerTexts()
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    hit(1, 1_000)
    hit(2, 2_000)
    await poll(page)
    await until(async () => (await rows(page).count()) === 2, "two rows")
    const copy = row(page, "host-1.example:443").getByRole("button", { name: "Copy host-1.example:443", exact: true })
    await copy.focus()
    await copy.evaluate((el) => { el.kept = true })
    hit(1, 3_000, { originalDestination: "198.51.100.7:443" })
    await poll(page)
    await row(page, "host-1.example:443").getByText("198.51.100.7:443", { exact: true }).waitFor()
    assert.equal(await page.evaluate(() => document.activeElement.kept === true), true, "the same button has the keys")

    const exit = row(page, "host-1.example:443").locator("[data-slot=exit-server]")
    await exit.focus()
    hit(3, 4_000)
    await poll(page)
    await until(async () => (await rows(page).count()) === 3, "a third row")
    assert.deepEqual(await order(), ["host-2.example:443", "host-1.example:443", "host-3.example:443"], "each row holds its place and a new one waits at the end")
    hit(1, 5_000, { exit: { kind: "direct" } })
    await poll(page)
    await until(async () => (await order())[0] === "host-1.example:443", "the rows ranked again")
    assert.deepEqual(await order(), ["host-1.example:443", "host-3.example:443", "host-2.example:443"])
  } finally { await close() }
})

/** What fails a header's fit at the viewport's width: a clipped label, a label out of its column, a table or page scrolling sideways. */
async function headerProblems(page) {
  const measure = () => page.evaluate(() => {
    const problems = []
    const container = document.querySelector("[data-slot=table-container]")
    if (container && container.scrollWidth > container.clientWidth + 1) problems.push(`table overflows container: ${container.scrollWidth} > ${container.clientWidth}`)
    if (document.documentElement.scrollWidth > document.documentElement.clientWidth) problems.push("the page scrolls sideways")
    for (const th of document.querySelectorAll("thead th")) {
      const thRect = th.getBoundingClientRect()
      const label = th.querySelector("button span") ?? th
      if (label.scrollWidth > label.clientWidth + 0.5) problems.push(`clipped label "${label.textContent}": ${label.scrollWidth} > ${label.clientWidth}`)
      const box = (th.querySelector("button") ?? th).getBoundingClientRect()
      if (box.left < thRect.left - 1 || box.right > thRect.right + 1) problems.push(`label escapes th "${label.textContent}": [${box.left},${box.right}] vs [${thRect.left},${thRect.right}]`)
    }
    return problems
  })
  let issues = await measure()
  for (let tries = 0; issues.length > 0 && tries < 20; tries++) {
    await page.waitForTimeout(50)
    issues = await measure()
  }
  return issues
}

/** Every header label the table shows at each width from 320 to 1440 px, each checked to fit. */
async function headersFit(page, what) {
  const seen = new Set()
  for (const width of [320, 390, 480, 704, 768, 960, 1100, 1280, WIDE]) {
    await page.setViewportSize({ width, height: 800 })
    await page.evaluate(() => document.fonts.ready)
    /* The columns follow `@container/main` a frame after the viewport changes. */
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    const issues = await headerProblems(page)
    assert.deepEqual(issues, [], `${what} width=${width}: ${issues.join("; ")}`)
    for (const label of await page.locator("thead th").allInnerTexts()) seen.add(label.trim())
  }
  return seen
}

test("Column headers never truncate in English or Russian, by mouse or touch, from 320 to 1440 px, for every connection, for one and for one device, and a long destination fits a 320 px Russian phone", async () => {
  seedDemo(daemon)
  const destination = "a".repeat(50) + ".example:443"
  const WORDS = {
    "en-US": { record: "Record", stop: "Stop", picker: "Filter", source: "Source", connection: "Connection", client: "Client", exit: "Exit" },
    "ru-RU": { record: "Записать", stop: "Стоп", picker: "Фильтр", source: "Источник", connection: "Подключение", client: "Клиент", exit: "Выход" },
  }
  for (const [locale, touch] of [["en-US", false], ["en-US", true], ["ru-RU", false], ["ru-RU", true]]) {
    const words = WORDS[locale]
    /* A closed tab leaves its recording to the daemon's expiry. */
    daemon.recordElsewhere(false)
    const { page, close } = await open("traffic", { width: 1440, height: 800, touch, locale, clock: true })
    try {
      await recorderButton(page).waitFor()
      await until(async () => !(await recorderButton(page).isDisabled()), "Record ready")
      const idle = await controlBoxes(page)
      await button(page, words.record).click()
      await button(page, words.stop).waitFor()
      assert.match(await recorderButton(page).innerText(), locale === "en-US" ? /^Stop 00:\d\d$/ : /^Стоп 00:\d\d$/)
      const stopping = await controlBoxes(page)
      assert.equal(stopping.clearX, idle.clearX, `${locale} touch=${touch}: Clear holds its place`)
      assert.ok(idle.width < stopping.width, `${locale} touch=${touch}: Record is compact, Stop grows`)
      daemon.recordHit({ slot: "appletv", destination: "203.0.113.8:443", clientIP: "192.168.1.23", clientName: "Apple TV" })
      daemon.recordHit({ slot: "appletv", destination, protocol: "tls", originalDestination: "198.51.100.9:443", rule: "h1", exit: { kind: "server", server: "de" }, clientIP: "192.168.1.14", clientName: "MacBook Pro of a very long device name" })
      await poll(page)
      await row(page, "203.0.113.8:443").waitFor()
      await row(page, destination).waitFor()
      const every = await headersFit(page, `${locale} touch=${touch} every connection`)
      assert.ok(every.has(words.source) && every.has(words.exit), `${locale}: both Source and Exit headers were checked`)
      const wide = await heads(page)
      assert.ok(wide[0] === words.source && wide[2] === words.exit, `${locale} touch=${touch}: at 1440 px Source → Destination → Exit flow left to right: ${wide.join(" | ")}`)
      await choose(page, "client:192.168.1.14", words)
      const device = await headersFit(page, `${locale} touch=${touch} one device`)
      assert.ok(device.has(words.connection) && device.has(words.exit), `${locale}: one device names its connections`)
      await button(page, locale === "ru-RU" ? "Убрать фильтр «Клиент»" : "Remove Client filter").click()
      if (locale === "ru-RU" && touch) {
        await page.setViewportSize({ width: 320, height: 568 })
        const long = row(page, destination)
        await long.getByRole("button", { name: `Копировать: ${destination}` }).waitFor()
        await long.locator("[data-slot=route-match]").filter({ hasText: /^Правило 1 · / }).waitFor()
        for (const el of [long, page.locator("[data-slot=main]")]) assert.equal(await el.evaluate((e) => e.scrollWidth <= e.clientWidth), true)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true)
        const search = await page.getByPlaceholder("Поиск", { exact: true }).boundingBox()
        assert.ok(search && search.width >= 150, "the search keeps its room on a phone, the controls wrapping under it")
      }

      await page.setViewportSize({ width: 1440, height: 800 })
      await button(page, words.stop).click()
      await button(page, words.record).waitFor()
      await choose(page, "slot:appletv", words)
      await until(() => page.url().endsWith("/traffic?slot=appletv"), "one connection picked")
      const one = await headersFit(page, `${locale} touch=${touch} one connection`)
      assert.ok(one.has(words.client) && one.has(words.exit), `${locale}: both Client and Exit headers were checked`)
      assert.ok(!one.has(words.source) && !one.has(words.connection), `${locale}: one connection never names Source or Connection`)
    } finally { await close() }
  }
})

/** Close connections beside Clear, the ask it opens, and the ask's parts. */
const closeButton = (page, name = "Close connections") => page.locator("button[data-control=close-connections]").and(page.getByRole("button", { name, exact: true }))
const ask = (page) => page.getByRole("alertdialog")
/** Every close the daemon was sent, in order, by connection, with its body. */
const closes = () => daemon.log().filter((r) => r.method === "POST" && /\/close-flows$/.test(r.path))
  .map((r) => ({ id: decodeURIComponent(/slots\/([^/]+)\/close-flows$/.exec(r.path)[1]), body: JSON.parse(r.body) }))
function assertClientCloses(before, clientIP, ids) {
  const sent = closes().slice(before)
  assert.deepEqual(sent.map((c) => c.id).toSorted(), ids.toSorted())
  for (const { body } of sent) assert.deepEqual(body, { clientIP })
}
async function openAsk(page) {
  await closeButton(page).click()
  await ask(page).waitFor()
  await until(() => page.evaluate(() => document.activeElement?.textContent === "Cancel"), "Cancel has the keys as the ask opens")
  assert.equal(await ask(page).locator("select, [role=combobox], [role=listbox]").count(), 0, "the ask holds no form: the pick is its target")
}
const title = (page) => ask(page).getByRole("heading").innerText()
const media = (page) => ask(page).locator("[data-slot=alert-dialog-media]")
const desc = async (page) => (await ask(page).locator("[data-slot=alert-dialog-description]").textContent()).replace(/\s+/g, " ").trim()
const keptNote = async (page) => (await ask(page).locator("[data-slot=close-kept]").textContent()).replace(/\s+/g, " ").trim()
const confirm = (page, name = "Close connections") => ask(page).getByRole("button", { name, exact: true })
const cancelAsk = async (page) => {
  await ask(page).getByRole("button", { name: "Cancel", exact: true }).click()
  await until(async () => (await ask(page).count()) === 0, "the ask closes")
}
const answered = (page) => until(async () => (await ask(page).count()) === 0, "the ask closes once it is answered")
/** Close connections can't act: a screen reader hears why, and a press opens the card that says it and no ask. */
async function blocked(page, why) {
  const at = closeButton(page)
  assert.equal(await at.getAttribute("aria-disabled"), "true")
  assert.equal(await at.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby")).textContent), why)
  await at.click({ force: true })
  await page.locator("[role=tooltip]").filter({ hasText: why }).waitFor()
  assert.equal(await ask(page).count(), 0)
  await page.keyboard.press("Escape")
  await page.mouse.move(0, 0)
  await page.locator("[role=tooltip]").waitFor({ state: "detached" })
}
const enabled = async (page) => assert.equal(await closeButton(page).getAttribute("aria-disabled"), null)

test("Traffic lists IPv6 clients and explains why their connections cannot be closed", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic", { clock: true })
  try {
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    const ip = "fd00::23"
    daemon.recordHit({ slot: "dns", clientIP: ip, network: "dns", protocol: "dns", destination: "ads.example", exit: { kind: "block" } })
    await poll(page)
    await row(page, "ads.example").waitFor()
    await choose(page, `client:${ip}`)
    assert.equal(await chipText(page), ip)
    await blocked(page, "Only IPv4 client connections can be closed")
    assert.equal(closes().length, 0)
  } finally { await close() }
})

test("a finger's tap on Close connections that can't act says why", async () => {
  seedDemo(daemon)
  daemon.changeSlot("dns", { exit: { kind: "direct" }, status: "direct" })
  const { page, close } = await open("traffic?slot=dns", { width: 390, touch: true })
  try {
    await closeButton(page).tap({ force: true })
    await page.locator("[role=tooltip]").filter({ hasText: "Direct traffic stays on UniFi — nothing to close" }).waitFor()
    assert.equal(await ask(page).count(), 0)
  } finally { await close() }
})

test("A client alone closes only its own live flows before recording and after Clear", async () => {
  seedDemo(daemon)
  daemon.changeSlot("dns", { exit: { kind: "direct" }, status: "direct" })
  daemon.set({ activity: { tcpAvailable: true, items: [
    { slot: "socks", network: "tcp", destination: FILES, clientIP: MACBOOK.clientIP, flows: 2 },
    { slot: "eu", network: "tcp", destination: "x.example:443", clientIP: MACBOOK.clientIP, flows: 3 },
    { slot: "eu", network: "udp", destination: DNS, clientIP: MACBOOK.clientIP, flows: 1 },
    { slot: "socks", network: "tcp", destination: FILES, clientIP: "192.168.1.31", flows: 1 },
  ] } })
  const { page, close } = await open("traffic", { clock: true })
  try {
    const ids = daemon.slots().map((s) => s.id).filter((id) => id !== "dns")
    await choose(page, "client:192.168.1.14")
    await openAsk(page)
    assert.equal(await desc(page), "Disconnects MacBook Pro (192.168.1.14) on all supported connections. UDP stays open on VPN Clients.")
    await confirm(page).click()
    await answered(page)
    assertClientCloses(0, MACBOOK.clientIP, ids)
    await toast(page, "MacBook Pro").getByText("Closed 5 connections").waitFor()
    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    hitFromDevices()
    await poll(page)
    await row(page, FILES).waitFor()
    await button(page, "Clear").click()
    await line(page).getByText(/Close connections to capture retries/).waitFor()
    const before = closes().length
    await openAsk(page)
    await confirm(page).click()
    await answered(page)
    assertClientCloses(before, MACBOOK.clientIP, ids)
  } finally { await close() }
})

test("Close connections closes what the pick shows, its ask weighed by what it reaches: every connection but UniFi OS, one connection, UniFi OS, or one client's", async () => {
  seedDemo(daemon)
  daemon.set({ activity: { tcpAvailable: true, items: [
    { slot: "socks", network: "tcp", destination: FILES, clientIP: MACBOOK.clientIP, flows: 2 },
    { slot: "socks", network: "udp", destination: "video.example.com:443", flows: 1 },
    { slot: "eu", network: "tcp", destination: "x.example:443", clientIP: MACBOOK.clientIP, flows: 3 },
    { slot: "eu", network: "udp", destination: DNS, clientIP: MACBOOK.clientIP, flows: 1 },
  ] } })
  const { page, close } = await open("traffic", { clock: true, width: WIDE })
  try {
    await line(page).getByText("Press Record to capture new connections.").waitFor()
    assert.equal(await page.locator("button[data-control=traffic-more]").count(), 0, "no ⋯ menu")
    assert.equal(await closeButton(page).getAttribute("data-variant"), "outline")
    assert.equal(await closeButton(page).locator("svg.lucide-unplug").count(), 1)
    await enabled(page)
    const [clear, hairline, unplug] = await Promise.all([button(page, "Clear").boundingBox(), page.locator("[data-slot=main] [data-slot=separator][data-orientation=vertical]").boundingBox(), closeButton(page).boundingBox()])
    assert.ok(clear && hairline && unplug && clear.x + clear.width < hairline.x && hairline.x + hairline.width < unplug.x, "a hairline between Clear and Close connections")

    /* Every row: every connection but UniFi OS, with red destructive AlertDialogMedia and tight title+description beside it. */
    const search = trafficSearch(page)
    const bar = page.locator("[data-slot=traffic-meta]")
    const [infoBox, barBox] = await Promise.all([button(page, "What’s recorded").boundingBox(), bar.boundingBox()])
    assert.ok(Math.abs(infoBox.x + infoBox.width - barBox.x - barBox.width) <= 1, "info stays at the right edge")
    await search.fill("EU")
    assert.equal((await bar.innerText()).trim(), "0 destinations")
    await openAsk(page)
    assert.equal(await title(page), "Close all connections?")
    assert.equal(await media(page).getAttribute("data-tone"), "bad")
    const [mediaBox, titleBox, descBox] = await Promise.all([
      media(page).boundingBox(),
      ask(page).getByRole("heading").boundingBox(),
      ask(page).locator("[data-slot=alert-dialog-description]").boundingBox(),
    ])
    assert.ok(mediaBox && titleBox && descBox, "header boxes measured")
    assert.ok(mediaBox.width <= 40 && mediaBox.x + mediaBox.width < titleBox.x, "AlertDialogMedia sits compactly left of the title")
    assert.ok(Math.abs(descBox.x - titleBox.x) <= 2 && descBox.y - (titleBox.y + titleBox.height) <= 8, "description sits tightly below the title to the right of the icon")
    assert.equal(await desc(page), "Disconnects active traffic across 6 VPN Clients, 1 proxy, 1 port forward and 1 network. UniFi OS isn’t affected.")
    await confirm(page, "Close all").waitFor()
    await cancelAsk(page)
    assert.equal(closes().length, 0, "Cancel sends nothing")
    await until(() => closeButton(page).evaluate((el) => el === document.activeElement), "the keys come back to Close connections")

    /* A LAN proxy picked: amber warning AlertDialogMedia with established inline ● Connection mark. */
    await choose(page, "slot:socks")
    await search.fill("")
    await openAsk(page)
    assert.equal(await title(page), "Close connections on Laptop proxy?")
    assert.equal(await media(page).getAttribute("data-tone"), "warn")
    assert.equal(await desc(page), "Every device using Laptop proxy will disconnect.")
    assert.equal(await ask(page).locator("[data-slot=inline-slot]").count(), 1)
    await confirm(page).click()
    await answered(page)
    assert.deepEqual(closes(), [{ id: "socks", body: {} }], "the whole connection: an empty body")
    await toast(page, "Laptop proxy").getByText("Closed 3 connections").waitFor()

    /* A VPN Client picked (amber), and UniFi OS (red), which only its own pick reaches. */
    await choose(page, "slot:eu")
    await openAsk(page)
    assert.equal(await title(page), "Close connections on EU?")
    assert.equal(await media(page).getAttribute("data-tone"), "warn")
    assert.equal(await desc(page), "Every device using EU will disconnect.")
    await cancelAsk(page)
    await choose(page, "slot:gateway")
    await enabled(page)
    await openAsk(page)
    assert.equal(await title(page), "Close UniFi OS connections?")
    assert.equal(await media(page).getAttribute("data-tone"), "bad")
    assert.equal(await desc(page), "Disconnects active gateway services using UniFi OS.")
    await cancelAsk(page)
    await choose(page, "client:192.168.1.14")
    await blocked(page, "UniFi OS traffic comes from the gateway. Remove the client filter to see it.")
    await removeFilter(page, "Client").click()

    /* Close all: every connection but UniFi OS, each once, in one toast. */
    await removeFilter(page, "Connection").click()
    await openAsk(page)
    await confirm(page, "Close all").click()
    await answered(page)
    assert.deepEqual(closes().slice(1).map((c) => c.id).toSorted(), daemon.slots().map((slot) => slot.id).toSorted(), "every connection once")
    assert.ok(closes().every((c) => Object.keys(c.body).length === 0), "each whole")
    assert.equal(requests("POST", "api/slots/gateway/close-flows").length, 0, "never UniFi OS")
    await toast(page, "All connections").getByText("Closed 3 connections · UDP reset").waitFor()
    const before = closes().length

    await button(page, "Record").click()
    await button(page, "Stop").waitFor()
    hitFromDevices()
    await poll(page)
    await until(async () => (await rows(page).count()) === 7, "every device's rows")
    const generation = daemon.recording().generation

    /* A recording shows two connections, but the client filter still covers all supported connections. */
    await choose(page, "client:192.168.1.14")
    await openAsk(page)
    assert.equal(await title(page), "Close client connections?")
    assert.equal(await media(page).getAttribute("data-tone"), "calm")
    assert.equal(await desc(page), "Disconnects MacBook Pro (192.168.1.14) on all supported connections. UDP stays open on VPN Clients.")
    assert.equal(await ask(page).locator("[data-slot=inline-slot]").count(), 0)
    await confirm(page).click()
    await answered(page)
    assertClientCloses(before, MACBOOK.clientIP, daemon.slots().map((s) => s.id))
    await toast(page, "MacBook Pro").getByText("No active connections to close").waitFor()
    assert.equal(daemon.recording().state, "recording", "the recording runs on")
    assert.equal(daemon.recording().generation, generation, "in the same generation")
    await button(page, "Stop").waitFor()
    await poll(page)
    assert.equal(await rows(page).count(), 2, "and keeps its rows")

    /* A kernel that can't close single sockets: client's skipped VPN Client shows an amber note, all/slot describe UDP-only reset. */
    daemon.setTcpDestroyAvailable(false)
    await poll(page)
    await choose(page, "client:192.168.1.31")
    await enabled(page)
    await choose(page, "slot:eu")
    await blocked(page, "This kernel can’t close individual TCP connections")
    await removeFilter(page, "Connection").click()
    await choose(page, "client:192.168.1.14")
    await enabled(page)
    await openAsk(page)
    assert.equal(await title(page), "Close client connections?")
    assert.equal(await desc(page), "Disconnects MacBook Pro (192.168.1.14) on all supported connections.")
    assert.equal(await keptNote(page), "VPN Clients are skipped because this gateway can’t close individual TCP connections.")
    const sent = closes().length
    await confirm(page).click()
    await answered(page)
    assertClientCloses(sent, MACBOOK.clientIP, ["dns", "nas", "socks"])
    await toast(page, "MacBook Pro").getByText("No active connections to close").waitFor()

    await removeFilter(page, "Client").click()
    await enabled(page)
    await openAsk(page)
    assert.equal(await desc(page), "Resets UDP on 6 VPN Clients and disconnects 1 proxy, 1 port forward and 1 network. UniFi OS isn’t affected.")
    await cancelAsk(page)
    await choose(page, "slot:eu")
    await enabled(page)
    await openAsk(page)
    assert.equal(await desc(page), "Resets UDP on EU. Active TCP connections stay open.")
    await cancelAsk(page)

    await choose(page, "slot:gateway")
    await openAsk(page)
    assert.equal(await desc(page), "Resets UDP for UniFi OS gateway services. Active TCP connections stay open.")
    await confirm(page).click()
    await answered(page)
    assert.deepEqual(requests("POST", "api/slots/gateway/close-flows").map((r) => JSON.parse(r.body)), [{}], "UniFi OS, once it is picked")
    await toast(page, "UniFi OS").getByText("UDP reset").waitFor()
    assert.equal(daemon.recording().state, "recording", "still recording")
  } finally { await close() }
})

test("With UniFi OS alone, every row has nothing Close connections may close, and picking UniFi OS closes its own", async () => {
  seedDemo(daemon)
  daemon.set({ slots: new Map() })
  const { page, close } = await open("traffic", { clock: true })
  try {
    await line(page).getByText("Press Record to capture new connections.").waitFor()
    await blocked(page, "Pick UniFi OS to close gateway connections")
    await choose(page, "slot:gateway")
    await enabled(page)
    await openAsk(page)
    assert.equal(await title(page), "Close UniFi OS connections?")
    assert.equal(await desc(page), "Disconnects active gateway services using UniFi OS.")
    await cancelAsk(page)
    await removeFilter(page, "Connection").click()
    await choose(page, "client:192.168.1.14")
    await blocked(page, "UniFi OS traffic comes from the gateway. Remove the client filter to see it.")
    assert.equal(closes().length, 0)
  } finally { await close() }
})

test("Close all leaves out a Network on Direct, which holds nothing to close, and says so where only Direct is left", async () => {
  daemon.set({ slots: new Map([
    ["eu", slotView("eu", 1, { name: "EU", exit: { kind: "group", group: "all-aurora" } })],
    ["guests", slotView("guests", 1, { name: "Guests", exit: { kind: "direct" }, ingress: { kind: "smartDns", interfaces: ["br10"], allow: [] } })],
  ]) })
  const { page, close } = await open("traffic", { clock: true })
  try {
    await openAsk(page)
    assert.equal(await desc(page), "Disconnects active traffic across 1 VPN Client.")
    await confirm(page, "Close all").click()
    await answered(page)
    assert.deepEqual(closes().map((c) => c.id), ["eu"])
    daemon.changeSlot("eu", null)
    await until(async () => (await closeButton(page).getAttribute("aria-disabled")) === "true", "nothing left to close")
    await blocked(page, "Direct traffic stays on UniFi — nothing to close")
  } finally { await close() }
})

test("A close with no answer or a refusal says so in the ask and is never sent again by itself; one that fails on some connections says where", async () => {
  seedDemo(daemon)
  const { page, close } = await open("traffic?slot=eu")
  const sent = []
  page.on("request", (request) => { if (request.url().includes("/close-flows")) sent.push(request.url()) })
  try {
    await line(page).getByText("Press Record to capture new connections.").waitFor()
    await page.route("**/api/slots/eu/close-flows", (route) => route.abort())
    await openAsk(page)
    await ask(page).evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
    const top = async () => (await ask(page).boundingBox()).y
    const start = await top()
    await confirm(page).click()
    await ask(page).getByText("Request timed out").waitFor()
    assert.equal(await top(), start, "the confirmation stays in place when a retry appears")
    assert.equal(await ask(page).count(), 1, "the ask stays open")
    await page.waitForTimeout(500)
    assert.equal(sent.length, 1, "sent once")
    await page.unroute("**/api/slots/eu/close-flows")
    await page.route("**/api/slots/eu/close-flows", (route) => route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ kind: "validation", reason: "slotGone", message: "That slot is gone." }) }))
    await confirm(page).click()
    await ask(page).locator("[data-slot=close-refused]").getByText("Connection removed").waitFor()
    assert.equal(await top(), start, "a refusal keeps the same top edge")
    assert.equal(await ask(page).getByText("Request timed out").count(), 0)
    assert.equal(sent.length, 2, "a second press is the owner's own")
    await cancelAsk(page)

    await removeFilter(page, "Connection").click()
    await openAsk(page)
    await confirm(page, "Close all").click()
    await answered(page)
    await toast(page, "All connections").getByText(/Couldn’t close on EU$/).waitFor()
    await page.waitForTimeout(500)
    assert.equal(sent.filter((url) => url.includes("/eu/")).length, 3, "the failed one is never sent again by itself")
    assert.equal(sent.filter((url) => url.includes("/gateway/")).length, 0)
  } finally { await close() }
})

test("With no connection there is nothing to read", async () => {
  seedDemo(daemon, { gateway: false })
  daemon.set({ slots: new Map() })
  const { page, close } = await open("traffic", { clock: true })
  try {
    await page.getByText("No connections yet").waitFor()
    await page.getByRole("link", { name: "Open Dashboard" }).waitFor()
    await page.clock.fastForward(9_000)
    assert.equal(reads().length, 0)
  } finally { await close() }
})
