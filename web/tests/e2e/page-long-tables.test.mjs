// The long tables, Traffic's and the servers', past the rows a table draws whole: what is drawn, reached and counted, and what a
// read costs that brings nothing new.
import assert from "node:assert/strict"
import { test } from "node:test"
import { seedDemo } from "./demo-seed.mjs"
import { groupView, server, source } from "./fake-daemon.mjs"
import { daemon, ENGINES, manyServers, open, rule, saveButton, servePage, until } from "./page-harness.mjs"

servePage()

const button = (page, name) => page.getByRole("button", { name, exact: true })
const drawn = (page) => page.locator("tbody [data-row-key]")
const table = (page) => page.locator("table").first()
/** Scrolls the page to its end, which moves as rows near it are drawn and measured. */
const toEnd = (page) => until(() => page.locator("[data-scroller]").evaluate((el) => {
  el.scrollTop = el.scrollHeight
  return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(el.scrollTop + el.clientHeight >= el.scrollHeight - 1))))
}), "the page's end")
/** Counts what changes in the table's rows while `run` runs. */
async function changes(page, run) {
  await table(page).evaluate((el) => {
    window.changed = 0
    window.watching = new MutationObserver((records) => { window.changed += records.length })
    window.watching.observe(el, { subtree: true, childList: true, characterData: true, attributes: true })
  })
  await run()
  return page.evaluate(() => { window.watching.disconnect(); return window.changed })
}

/** Records `count` destinations, the first the newest. */
async function recorded(page, count) {
  await button(page, "Record").click()
  await button(page, "Stop").waitFor()
  const at = Date.now()
  for (let i = 1; i <= count; i++) daemon.recordHit({ slot: "appletv", destination: `host-${i}.example:443`, exit: { kind: "direct" }, at: at - i * 100 })
  await page.getByText("host-1.example:443", { exact: true }).waitFor()
}

test("1,200 recorded destinations draw the rows near the screen alone, count and number them all, reach the last, and draw nothing again for a read that brings nothing new", async () => {
  seedDemo(daemon)
  daemon.set({ recorder: { session: null, simulate: null, arms: true, generations: 0 } })
  const { page, close } = await open("traffic")
  try {
    await recorded(page, 1_200)
    await until(async () => (await page.locator("[data-slot=traffic-meta] [role=status]").innerText()) === "1200 destinations", "every destination counted")
    assert.ok((await drawn(page).count()) < 60, `${await drawn(page).count()} rows drawn`)
    assert.equal(await table(page).getAttribute("aria-rowcount"), "1201")
    const reads = () => daemon.log().filter((r) => r.path.endsWith("api/activity/recording")).length
    const before = reads()
    assert.equal(await changes(page, () => until(() => reads() >= before + 2, "two more reads")), 0, "neither the clock nor a read touches the table")

    await toEnd(page)
    const last = page.locator("[data-slot=traffic-row]").filter({ hasText: "host-1200.example:443" })
    await last.waitFor()
    assert.equal(await last.getAttribute("aria-rowindex"), "1201")
    assert.equal(await last.evaluate((el) => { const box = el.getBoundingClientRect(); const main = el.closest("[data-scroller]").getBoundingClientRect(); return box.bottom <= main.bottom + 1 && box.top >= main.top }), true, "in sight")

    await page.getByRole("textbox", { name: "Search traffic", exact: true }).fill("host-777.")
    await until(async () => (await drawn(page).count()) === 1, "the one that matches")
    assert.equal(await table(page).getAttribute("aria-rowcount"), null, "a short table draws every row")
    await page.getByText("1 of 1200 destinations", { exact: true }).waitFor()
  } finally { await close() }
})

test("Tab goes through a long table row by row past what was drawn, and back in from its end", async () => {
  seedDemo(daemon)
  daemon.set({ recorder: { session: null, simulate: null, arms: true, generations: 0 } })
  const { page, close } = await open("traffic")
  try {
    await recorded(page, 400)
    await button(page, "Copy host-1.example:443").focus()
    const reached = () => page.evaluate(() => Number(document.activeElement.closest("[data-row-key]")?.getAttribute("aria-rowindex") ?? 0))
    const seen = [await reached()]
    while (seen.length < 60) {
      await page.keyboard.press("Tab")
      const at = await reached()
      if (at !== seen.at(-1)) seen.push(at)
    }
    assert.deepEqual(seen, Array.from({ length: 60 }, (_, i) => i + 2), "no row skipped")

    await page.locator("body").evaluate((el) => { const end = document.createElement("button"); end.id = "past"; el.append(end); end.focus() })
    await page.keyboard.press("Shift+Tab")
    assert.equal(await reached(), 401, "the last row, back from what follows the table")
  } finally { await close() }
})

for (const engine of ENGINES) test(`Rows that arrive above leave a long table's scrolled view where it is, and at its top show at once (${engine})`, async () => {
  seedDemo(daemon)
  daemon.set({ recorder: { session: null, simulate: null, arms: true, generations: 0 } })
  const { page, close } = await open("traffic", { engine })
  try {
    await recorded(page, 600)
    await page.locator("[data-scroller]").evaluate((el) => { el.scrollTop = 9_000 })
    const middle = () => page.evaluate(() => {
      const row = document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest("[data-row-key]")
      return row ? { key: row.dataset.rowKey, top: row.getBoundingClientRect().top } : null
    })
    await until(async () => (await middle()) !== null, "rows where the page was scrolled to")
    await page.waitForTimeout(400)
    const was = await middle()
    const topOf = (key) => page.evaluate((k) => document.querySelector(`[data-row-key="${k}"]`)?.getBoundingClientRect().top ?? null, key)
    const arrive = (what) => { for (let i = 1; i <= 5; i++) daemon.recordHit({ slot: "appletv", destination: `${what}-${i}.example:443`, exit: { kind: "direct" }, at: Date.now() + i }) }
    arrive("new")
    await page.getByText("605 destinations", { exact: true }).waitFor()
    await page.waitForTimeout(400)
    const now = await topOf(was.key)
    assert.ok(now !== null && Math.abs(now - was.top) <= 2, `the row in the middle stayed: ${was.top} and ${now}`)

    await page.locator("[data-scroller]").evaluate((el) => { el.scrollTop = 0 })
    await page.getByText("new-5.example:443", { exact: true }).waitFor()
    await page.waitForTimeout(400)
    arrive("newer")
    await page.getByText("610 destinations", { exact: true }).waitFor()
    await page.waitForTimeout(400)
    assert.equal(await page.locator("[data-scroller]").evaluate((el) => el.scrollTop), 0, "the page's top stays its top")
    assert.equal(await drawn(page).first().locator("bdi").first().innerText(), "newer-5.example:443")
  } finally { await close() }
})

test("1,200 servers draw the rows near the screen alone, best first to the last, open and keep a far one's details, and draw nothing again for a read that moves none of them", async () => {
  manyServers(1_200)
  const { page, close } = await open("servers")
  try {
    await button(page, "Node 1x").waitFor()
    await page.getByText("1200 servers", { exact: true }).waitFor()
    assert.ok((await drawn(page).count()) < 70, `${await drawn(page).count()} rows drawn`)
    assert.equal(await table(page).getAttribute("aria-rowcount"), "1201")
    const reads = () => daemon.log().filter((r) => r.path.endsWith("api/state")).length
    const before = reads()
    assert.equal(await changes(page, async () => {
      daemon.changeHost({})
      await until(() => reads() > before, "the state read again")
      await page.waitForTimeout(400)
    }), 0, "a read that moves no server draws no row")

    await toEnd(page)
    const last = button(page, "Node 1200x")
    await last.click()
    const details = page.getByRole("dialog")
    await details.waitFor()
    await page.keyboard.press("Escape")
    await details.waitFor({ state: "detached" })
    assert.equal(await last.evaluate((el) => el === document.activeElement), true, "its details give the keys back to its row")

    await page.getByRole("textbox", { name: "Search servers", exact: true }).fill("Node 1150x")
    await until(async () => (await drawn(page).count()) === 1, "the one that matches")
  } finally { await close() }
})

test("A long source's rows stand under their configs' headings wherever the page is scrolled to, and a long group's row ticked far down stays put", async () => {
  /* Six configs of 100 servers each. */
  const configs = Array.from({ length: 6 }, (_, c) => ({ key: `cfg-${c + 1}`, place: c + 1, name: `Config ${c + 1}`, servers: 100, skipped: [] }))
  const catalogue = configs.flatMap((config, c) => Array.from({ length: 100 }, (_, i) => server(`l-${c * 100 + i + 1}`, `Node ${c * 100 + i + 1}x`, "NL", 10 + i, {
    home: config.key, seen: [{ config: config.name, configKey: config.key, tag: `t${i + 1}`, position: i + 1 }],
  })))
  const group = groupView("mine", 1, { name: "Mine", members: rule([], [], "ticked"), ticked: ["l-1", "l-2"] }, [], catalogue)
  daemon.set({ catalogue, sources: new Map([["aurora", { ...source(3), feed: { configs }, resolved: catalogue.map((s) => s.id), stored: catalogue.length }]]), slots: new Map(), groups: new Map([["mine", group]]) })
  const { page, close } = await open("sources/aurora")
  try {
    await button(page, "Node 1x").waitFor()
    assert.ok((await drawn(page).count()) < 90, `${await drawn(page).count()} rows drawn`)
    assert.equal(await table(page).getAttribute("aria-rowcount"), "607", "its rows, its headings and its header")
    await page.locator("[data-scroller]").evaluate((el) => { el.scrollTop = el.scrollHeight / 2 })
    const sighted = () => page.evaluate(() => {
      const row = document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest("tr")
      return row ? { name: row.innerText, heading: row.closest("tbody").querySelector("th[scope=rowgroup]")?.innerText ?? null } : null
    })
    const at = await until(async () => { const seen = await sighted(); return seen !== null && /Node \d+x/.test(seen.name) ? seen : null }, "a server in the middle")
    const n = Number(/Node (\d+)x/.exec(at.name)[1])
    assert.match(at.heading, new RegExp(`^Config ${Math.ceil(n / 100)}\\b`), "its own config's heading is drawn with it")

    await page.goto(`${daemon.url}groups/mine`)
    await page.getByRole("button", { name: /^Show \d+ other servers?$/ }).click()
    await toEnd(page)
    const box = page.getByRole("checkbox", { name: "Select Node 600x", exact: true })
    const was = await box.boundingBox()
    await box.click()
    await until(async () => (await box.getAttribute("aria-checked")) === "true", "ticked")
    await page.waitForTimeout(300)
    assert.ok(Math.abs((await box.boundingBox()).y - was.y) <= 2, "the row under the press stays")
    await saveButton(page).click()
    await until(() => daemon.group("mine").ticked.includes("l-600"), "and Save keeps it")
  } finally { await close() }
})
