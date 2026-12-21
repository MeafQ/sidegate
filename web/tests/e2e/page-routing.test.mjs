// The page end to end against the fake daemon: a routed tile on the board, deletes a route's rules stand in the way of, the moves
// Events names by rule, All servers, and how sure Stability is. The Route page's own checks are page-route.test.mjs's, and Lists &
// feeds' page-lists.test.mjs's.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { feedList, groupView, library, manualList, routeOf, rule as routeRule, ruleView, server, slice, slotView } from "./fake-daemon.mjs"
import { board, card, daemon, dot, nav, open, opened, requests, rowOf, rule, servePage, shownWords, tile, toneOf, until } from "./page-harness.mjs"

servePage()

const GROUP = { kind: "group", group: "all-aurora" }
const LISTS = [manualList("us", "US streaming", "video.example\n1.1.1.1/32\n"), feedList("community", "Community", { slices: { "": slice({ domains: ["domain:community.example"], domainCount: 1500 }) } }), manualList("ads", "Ads", "ads.example\n")]

/** A rule of Home on one list, and how its slot runs it: `rest` changes the slot's view of it. */
const on = (id, list, exit, rest = {}) => ({ stored: routeRule(id, exit, { refs: [{ source: list, slice: "" }] }), view: ruleView(id, exit, rest) })

/** Seeds Apple TV on the route sr-tv ("Home") of `rules`, beside EU on All Aurora. */
const seedSplit = (rules = [], { def = { kind: "direct" }, name = "Home" } = {}) => {
  const lib = library(LISTS, [routeOf("sr-tv", name, def, rules.map((r) => r.stored))])
  const tv = { ...slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "sr-tv" }, rules: rules.map((r) => r.view) }, lib.routes), createdAt: new Date(Date.now() + 60_000).toISOString() }
  daemon.set({ ...lib, slots: new Map([["eu", daemon.slot("eu")], ["tv", tv]]) })
}
/** The second source, whose servers join Aurora's. */
const addSecondSource = () => daemon.addAcme()

const splitLine = (page) => tile(page, "Apple TV").locator("[data-slot=route-state]")
const routes = (page) => page.locator("[data-slot=route-rows]")
const routeRows = (page) => routes(page).locator("[data-slot=route-row]").evaluateAll((all) => all.map((r) => r.textContent.replace(/\s+/g, " ").trim()))
const routePuts = (id = "sr-tv") => requests("PUT", `api/routes/${id}`)
const routeSent = (n = -1, id = "sr-tv") => JSON.parse(routePuts(id).at(n).body)
const slotPuts = (id = "tv") => requests("PUT", `api/slots/${id}`)
const slotSent = (n = -1, id = "tv") => JSON.parse(slotPuts(id).at(n).body)

describe("routes on the board, in deletes and in Events", () => {
  test("the routed tile's routes list every rule, however many, and the default after them, in a list that scrolls within its height", async () => {
    const lists = ["us", "community", "ads"]
    seedSplit(Array.from({ length: 14 }, (_, i) => on(`r${i + 1}`, lists[i % 3], i % 2 ? { kind: "block" } : GROUP)))
    const { page, close } = await open("")
    try {
      await splitLine(page).click()
      const rules = routes(page)
      await rules.waitFor()
      assert.equal(await rules.locator(":scope > *").count(), 15, "every rule, none behind a count, and Everything else")
      assert.doesNotMatch(await rules.innerText(), /more/, "no + N more")
      const [last, fallback] = (await routeRows(page)).slice(-2)
      assert.match(last, /^14\D.*Block$/, "each rule by its number, the fourteenth last of them")
      assert.equal(fallback, "Everything elseDirect", "the default after the rules")
      const box = await rules.evaluate((el) => ({ max: getComputedStyle(el).maxHeight, overflow: getComputedStyle(el).overflowY, scrolls: el.scrollHeight > el.clientHeight }))
      const bound = await page.evaluate(() => `${Math.min(24 * parseFloat(getComputedStyle(document.documentElement).fontSize), 0.6 * innerHeight)}px`)
      assert.deepEqual(box, { max: bound, overflow: "auto", scrolls: true }, "bounded at min(24rem, 60vh), and scrolls past its height")
      const at = await rules.boundingBox()
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2)
      await page.mouse.wheel(0, 400)
      await until(() => rules.evaluate((el) => el.scrollTop > 0), "the pointer on the routes scrolls them")
      assert.equal(await rules.locator(":scope > *").last().evaluate((el) => { const r = el.getBoundingClientRect(), p = el.parentElement.getBoundingClientRect(); return r.bottom <= p.bottom + 0.5 }), true, "the last rule in sight")
    } finally {
      await close()
    }
  })

  test("the routed tile's status row counts its rules while all carries, and says the worst of the rest: offline before moving before checked", async () => {
    seedSplit([on("r1", "us", GROUP), on("r2", "community", GROUP), on("r3", "ads", GROUP)])
    daemon.set({ catalogue: daemon.catalogue().map((s) => (s.id === "l-ams" ? { ...s, health: { ...s.health, verdict: "failed" } } : s)) })
    const { page, close } = await open("")
    try {
      const words = async () => shownWords(splitLine(page))
      await until(async () => (await words()) === "3 rules · else Direct", "every rule carries, on a server that fails or not: the dot says that")
      daemon.changeRule("tv", "r1", { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null })
      await until(async () => (await words()) === "1 of 3 rules offline", "a rule offline")
      assert.equal(await toneOf(splitLine(page).getByText("1 of 3 rules offline", { exact: true })), "bad")
      await dot(tile(page, "Apple TV"), "Direct · 1 rule offline").waitFor()
      for (const id of ["r1", "r2", "r3"]) daemon.changeRule("tv", id, { status: "serving", downReason: null, server: "l-fra", appliedServer: "l-ams", pending: true })
      for (const id of ["r1", "r2", "r3"]) daemon.changeRule("tv", id, { appliedServer: "l-fra" })
      await until(async () => (await words()) === "3 rules Switching…", "moving")
      for (const id of ["r1", "r2", "r3"]) daemon.changeRule("tv", id, { status: "checking", server: null, appliedServer: null, pending: false })
      await until(async () => (await words()) === "3 rules Checking…", "checked")
    } finally {
      await close()
    }
  })

  test("a group that a route's rule is on is deleted once the rule is pointed elsewhere there", async () => {
    daemon.set({ groups: new Map([...daemon.groups().map((g) => [g.id, g]), ["de", groupView("de", 1, { name: "Germany", members: rule([], ["DE"]) })]]) })
    seedSplit([on("r1", "us", { kind: "group", group: "de" })])
    daemon.changeRoute("sr-tv", {})
    const { page, close } = await open("groups/de")
    try {
      await page.getByRole("button", { name: "Delete Germany" }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete Germany?" })
      const exit = doomed.getByRole("combobox", { name: "Exit of Home (rule 1)" })
      assert.equal(await shownWords(exit), "Select new exit")
      await exit.click()
      await opened(page).getByRole("option", { name: "Block", exact: true }).click()
      await until(() => doomed.getByRole("button", { name: "Delete", exact: true }).isEnabled(), "Delete enables")
      assert.deepEqual(routeSent(), { name: "Home", default: { kind: "direct" }, rules: [{ id: "r1", inline: [], refs: [{ source: "us", slice: "" }], exit: { kind: "block" } }] })
      await doomed.getByRole("button", { name: "Delete", exact: true }).click()
      await until(() => daemon.group("de") === undefined, "the group goes")
    } finally {
      await close()
    }
  })

  test("a source's delete offers no replacement it takes with it: the source, its servers, the groups it removes, or All servers it empties", async () => {
    addSecondSource()
    seedSplit([on("r1", "us", { kind: "server", server: "l-fra" })])
    daemon.changeRoute("sr-tv", {})
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      const exit = usedBy.getByRole("combobox", { name: "Exit of Home (rule 1)" })
      await exit.click()
      await opened(page).locator('[data-value^="server:"]').first().waitFor()
      const values = await opened(page).locator("[cmdk-item]").evaluateAll((els) => els.map((el) => el.getAttribute("data-value")))
      const aurora = new Set(daemon.catalogue().filter((l) => l.source === "aurora").map((l) => `server:${l.id}`))
      assert.deepEqual(values.filter((v) => aurora.has(v) || v === "source:aurora" || v === "group:all-aurora"), [], "nothing the delete takes is offered")
      assert.ok(values.includes("source:acme") && values.includes("all") && values.some((v) => v.startsWith("server:")), `what stays is offered: ${values}`)
    } finally {
      await close()
    }
  })

  test("a source's delete that empties All servers offers no All servers in its place", async () => {
    seedSplit([on("r1", "us", { kind: "all" })])
    daemon.changeRoute("sr-tv", {})
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      await page.getByRole("alertdialog").getByRole("combobox", { name: "Exit of Home (rule 1)" }).click()
      await opened(page).getByRole("option", { name: "Block", exact: true }).waitFor()
      assert.equal(await opened(page).locator('[data-value="all"]').count(), 0)
    } finally {
      await close()
    }
  })

  test("a source with a server a route's rule is on lists that route, and a move names the rule in Events", async () => {
    seedSplit([on("r1", "us", { kind: "server", server: "l-fra" })])
    const moved = (id, owner, slots) => ({ id, owner, slots, intent: 1, from: { kind: "direct" }, to: { kind: "up", server: "l-fra" }, reason: "failureMove", evidence: [], requestedAt: new Date().toISOString(), appliedAt: new Date().toISOString() })
    daemon.set({ switches: [moved("e1", { kind: "rule", slot: "tv", rule: "r1" }, ["tv"]), moved("e2", { kind: "rule", slot: "tv", rule: "old" }, ["tv"]), moved("e3", { kind: "builtin", builtin: "all" }, ["eu", "tv"])] })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      await usedBy.getByRole("combobox", { name: "Exit of Home (rule 1)" }).waitFor()
      await usedBy.getByRole("combobox", { name: "Exit of EU", exact: true }).waitFor()
      await page.goto(`${daemon.url}events`)
      const moves = page.locator("ol > li")
      await moves.first().waitFor()
      await until(async () => (await moves.count()) === 3, "three moves")
      const named = await moves.evaluateAll((lis) => lis.map((li) => [...li.querySelectorAll("a")].map((a) => a.title)))
      for (const names of [["Apple TV", "Home #1"], ["Apple TV", "Home · removed rule"], ["EU", "Apple TV", "All servers"]]) assert.ok(named.some((n) => JSON.stringify(n) === JSON.stringify(names)), `a move links ${names}: ${JSON.stringify(named)}`)
      await page.goto(`${daemon.url}servers`)
      const more = rowOf(page, "Frankfurt").locator("td[data-col=usedBy] [data-slot=used-by-more]")
      await more.waitFor()
      await more.click()
      const popover = page.getByRole("dialog", { name: "Used by 1 exit" })
      const carries = popover.locator("a")
      await until(async () => JSON.stringify(await carries.evaluateAll((as) => as.map((a) => a.title))) === JSON.stringify(["Home #1", "Apple TV"]), "the server says which route's rule and client it carries, never a bare rule")
      assert.equal(await carries.nth(0).getAttribute("aria-label"), "Home #1", "the rule's link is named by its route and its place")
    } finally {
      await close()
    }
  })
})

describe("All servers", () => {
  const exitMenu = async (page) => {
    await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).click()
    await opened(page).getByRole("option").first().waitFor()
  }
  const headings = (page) => opened(page).locator("[cmdk-group-heading]").evaluateAll((els) => els.map((el) => el.textContent.replace(/PingStability$/, "").trim()))
  const all = (page) => opened(page).locator('[cmdk-item][data-value="all"]')

  test("isn't offered with one source, and with two is first under Sources, after Groups, with how many servers it has", async () => {
    const { page, close } = await open("")
    try {
      await exitMenu(page)
      assert.deepEqual(await headings(page), ["Groups", "Sources", "Single servers · No failover"])
      assert.equal(await all(page).count(), 0)
      await page.keyboard.press("Escape")
      addSecondSource()
      daemon.refreshDocument("acme")
      await until(async () => (await nav(page).getByRole("link").filter({ hasText: "Acme" }).count()) === 1, "the second source")
      await exitMenu(page)
      assert.deepEqual(await headings(page), ["Groups", "Sources", "Single servers · No failover"], "with no heading of its own")
      assert.match((await all(page).innerText()).replace(/\s+/g, " "), /^All servers · 15 9 \/ 13 ms/)
      await page.keyboard.type("Netherlands")
      await until(async () => (await opened(page).getByRole("option").filter({ hasText: "Amsterdam · Aurora" }).count()) === 1, "a server is found by its country's name")
    } finally {
      await close()
    }
  })

  test("picked, its line reads the server the daemon chose for it, read-only: no menu of its servers to switch", async () => {
    addSecondSource()
    seedSplit([on("r1", "us", { kind: "all" })], { def: { kind: "all" } })
    const { page, close } = await open("")
    try {
      await exitMenu(page)
      await all(page).click()
      await until(() => daemon.slot("eu").exit.kind === "all", "EU is on All servers")
      assert.deepEqual(slotSent(-1, "eu"), { kind: "setExit", exit: { kind: "all" }, duration: "always" })
      const line = tile(page, "EU").locator("[data-slot=slot-line]")
      await until(async () => / ms$/.test((await line.innerText()).trim()), "EU's line names its server and its ping")
      assert.equal(await line.locator("[role=combobox], [aria-haspopup]").count(), 0, "nothing on it opens a menu")
      await line.click()
      await page.waitForTimeout(200)
      assert.equal(await page.locator("[cmdk-list]").count(), 0, "a press on it opens no server menu")
      assert.equal(requests("POST", "api/built-ins/all/preferred/l-par").length, 0)
    } finally {
      await close()
    }
  })

  test("picked with no server left it stays in sight, not to be picked and with no page to open", async () => {
    daemon.set({ catalogue: [], groups: new Map(), slots: new Map([["eu", { ...slotView("eu", 3, { name: "EU", exit: { kind: "all" } }), status: "failed", downReason: "noUsableServer", server: null, appliedServer: null }]]) })
    const { page, close } = await open("")
    try {
      const line = tile(page, "EU").locator("[data-slot=slot-line]")
      await until(async () => (await line.innerText()) === "No servers", "the tile says it")
      assert.equal(await line.getByRole("link").count(), 0)
      await exitMenu(page)
      assert.equal(await all(page).getAttribute("aria-disabled"), "true")
      assert.equal((await all(page).innerText()).replace(/\s+/g, " ").trim(), "All servers No servers")
      assert.equal(await all(page).getByRole("link").count(), 0)
    } finally {
      await close()
    }
  })

  test("keeps the source whose servers are the last it has", async () => {
    daemon.changeSlot("eu", { exit: { kind: "all" } })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      assert.equal(await shownWords(usedBy.getByRole("combobox", { name: "Exit of EU" })), "Select new exit")
      assert.match(await shownWords(usedBy.getByRole("listitem")), /^EU · on All servers\b/)
    } finally {
      await close()
    }
  })
})

describe("how sure Stability is", () => {
  const health = (patch) => { const base = server("x", "x", "NL", 20).health; return { ...base, ...patch } }
  const seed = () => daemon.set({
    catalogue: [
      server("l-ams", "Amsterdam", "NL", 15, { health: health({ factor: 1.04 }) }),
      server("l-fra", "Frankfurt", "DE", 9, { health: health({ factor: 1.25, incidents7d: 0, seenWorking7dMs: 2 * 3600e3 }) }),
      server("l-par", "Paris", "FR", 19, { health: health({ factor: 1.25, verdict: "unknown", checkedAt: null, current: false, seenWorking7dMs: null }) }),
    ],
  })
  const mark = (within) => within.locator("[data-slot=bars]")
  const drawn = (within) => mark(within).evaluate((el) => ({ confidence: el.dataset.confidence, lit: el.dataset.lit ?? null, words: el.textContent, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height, bars: [...el.children].map((b) => b.getBoundingClientRect().height) }))
  const heard = (within) => mark(within).locator("xpath=ancestor::button").getAttribute("aria-label")

  test("a server measured has its bars, one with a little on record dimmed bars, and one never checked the dash, each in the same room and heard as what it is", async () => {
    seed()
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await rowOf(page, "Amsterdam").waitFor()
      assert.deepEqual(await drawn(rowOf(page, "Amsterdam")), { confidence: "measured", lit: "4", words: "", width: 18, height: 12, bars: [3, 6, 9, 12] })
      assert.deepEqual(await drawn(rowOf(page, "Frankfurt")), { confidence: "low", lit: "2", words: "", width: 18, height: 12, bars: [3, 6, 9, 12] })
      assert.deepEqual(await drawn(rowOf(page, "Paris")), { confidence: "none", lit: null, words: "—", width: 18, height: 12, bars: [] })
      assert.equal(await heard(rowOf(page, "Amsterdam")), "Stability 4 of 4. No failure in the last 7 days. Active 7 days in the last 7 days.")
      assert.equal(await heard(rowOf(page, "Frankfurt")), "Limited history. No failure in the last 7 days. Active 2 hours in the last 7 days.")
      assert.equal(await heard(rowOf(page, "Paris")), "Stability not checked yet.")
      await mark(rowOf(page, "Frankfurt")).hover()
      await until(async () => (await card(page).innerText().catch(() => "")) === "Limited history\nFailures (7d)\n0\nActive (7d)\n2h", "its card")
      assert.equal(await toneOf(card(page).getByText("Limited history", { exact: true })), "muted")
    } finally {
      await close()
    }
  })

  test("the header's card draws and names all five marks", async () => {
    seed()
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await page.locator("thead").getByRole("button", { name: "Stability", exact: true }).hover()
      const legend = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Moderate" })
      await legend.waitFor()
      assert.equal((await legend.innerText()).replace("—", "").replace(/\s+/g, " ").trim(), "High Moderate Low Limited history Not checked")
      assert.deepEqual(await legend.locator("[data-slot=bars]").evaluateAll((els) => els.map((el) => `${el.dataset.confidence} ${el.dataset.lit ?? "—"}`)), ["measured 4", "measured 2", "measured 0", "low 2", "none —"])
    } finally {
      await close()
    }
  })

  test("a row outside a group dims its mark with the row, and the Exit menu's pool with no server to speak of draws only the ping dash", async () => {
    seed()
    daemon.set({ groups: new Map([["de", groupView("de", 1, { name: "Germany", members: rule([], ["DE"]) }, ["eu"], daemon.catalogue())], ["far", { ...groupView("far", 1, { name: "Far", members: rule([], ["DE"]) }, [], daemon.catalogue()), firstChoice: "l-unread" }]]) })
    const { page, close } = await open("groups/de", { width: 1280 })
    try {
      await page.getByRole("button", { name: /^Show \d+ other servers?$/ }).click()
      const cell = rowOf(page, "Amsterdam").locator("td").filter({ has: page.locator("[data-slot=bars]") })
      assert.equal(await toneOf(cell), "muted")
      await page.goto(daemon.url)
      await board(page).getByRole("combobox", { name: "Exit of EU" }).click()
      const far = opened(page).getByRole("option").filter({ hasText: "Far" })
      await far.waitFor()
      assert.equal(await far.locator("[data-slot=bars]").count(), 0)
      assert.match(await far.innerText(), /—/, "the ping's dash")
    } finally {
      await close()
    }
  })
})

