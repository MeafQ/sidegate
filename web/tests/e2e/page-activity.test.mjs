import assert from "node:assert/strict"
import { test } from "node:test"
import { seedDemo } from "./demo-seed.mjs"
import { daemon, open, requests, servePage, until } from "./page-harness.mjs"

servePage()

const trigger = (page) => page.getByRole("button", { name: "Live traffic" })
const reads = () => requests("GET", "api/activity")
const matches = () => requests("POST", "api/match")

test("Live traffic reads on open, tests one expanded route, drops closed destinations and stops on close", async () => {
  seedDemo(daemon)
  const { page, close } = await open("", { clock: true })
  try {
    await trigger(page).waitFor()
    assert.equal(reads().length, 0)
    await trigger(page).click()
    const dialog = page.getByRole("dialog")
    const row = dialog.getByRole("button", { name: /203\.0\.113\.8:443/ })
    await row.waitFor()
    assert.match(await row.innerText(), /Apple TV · TCP ×4/)
    assert.match(await row.innerText(), /83.2 KB/)
    assert.equal(matches().length, 0)
    await row.click()
    await dialog.getByText("Rule 1 · 203.0.113.0/24 → Fast EU").waitFor()
    assert.equal(matches().length, 1)
    assert.equal(await dialog.getByText(/Tests the IP only/).count(), 0, "no earlier rule can change this result")
    await dialog.getByRole("button", { name: /192\.0\.2\.12:443/ }).click()
    await dialog.getByText(/Tests the IP only/).waitFor()
    await dialog.getByRole("button", { name: /video\.example/ }).click()
    await dialog.getByText(/Current exit/).waitFor()
    assert.equal(matches().length, 2)
    daemon.set({ activity: { tcpAvailable: true, items: [] } })
    await page.clock.fastForward(3_100)
    await dialog.getByText("No active flows").waitFor()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "detached" })
    const before = reads().length
    await page.clock.fastForward(12_000)
    assert.equal(reads().length, before)
    assert.equal(await trigger(page).evaluate((el) => document.activeElement === el), true)
  } finally { await close() }
})

test("Filtering by connection asks the daemon, searching stays on the page and unavailable TCP is distinct from idle", async () => {
  seedDemo(daemon)
  daemon.set({ activity: { tcpAvailable: false, items: [{ slot: "socks", network: "udp", destination: "video.example:443", flows: 1, up: 31, down: null }] } })
  const { page, close } = await open("")
  try {
    await trigger(page).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByText(/TCP data for VPN/).waitFor()
    await dialog.getByText(/31 B/).waitFor()
    await dialog.getByRole("combobox").click()
    await page.getByRole("option", { name: "Laptop proxy" }).click()
    await until(() => reads().some((r) => r.search === "?slot=socks"), "a scoped activity read")
    await dialog.getByText("video.example:443").waitFor()
    assert.equal(await dialog.getByText(/TCP data for VPN/).count(), 0)
    const field = dialog.getByPlaceholder("Search destinations")
    await field.fill("outside.example")
    await dialog.getByText("video.example:443").waitFor({ state: "hidden" })
    await field.fill("video")
    await dialog.getByText("video.example:443").waitFor()
    assert.equal(reads().some((r) => r.search.includes("outside")), false)
    assert.equal(matches().length, 0)
  } finally { await close() }
})

test("Live traffic retries a failed read and fits a long destination on a narrow Russian phone", async () => {
  seedDemo(daemon)
  const destination = "a".repeat(50) + ".example:443"
  daemon.set({ readFails: { "api/activity": 1 }, activity: { tcpAvailable: true, items: [{ slot: "socks", network: "udp", destination, flows: 1, up: 1, down: 2 }] } })
  const { page, close } = await open("", { width: 320, height: 568, touch: true, locale: "ru-RU" })
  try {
    await page.getByRole("button", { name: "Текущий трафик" }).tap()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("button", { name: /Повторить/ }).tap()
    const address = dialog.getByText(destination)
    await address.tap()
    await dialog.getByText(/Текущий выход/).waitFor()
    for (const el of [address, dialog]) assert.equal(await el.evaluate((e) => e.scrollWidth <= e.clientWidth), true)
  } finally { await close() }
})

test("An exit that is still switching offers no route verdict. A stale verdict cannot name the new rule.", async () => {
  seedDemo(daemon)
  const pending = { ...daemon.slot("appletv"), pending: true }
  daemon.set({ slots: new Map([["appletv", pending], ["laptop", daemon.slot("laptop")]]) })
  const { page, close } = await open("")
  try {
    await page.route("**/api/match", async (route) => {
      const response = await route.fetch()
      const json = await response.json()
      for (const result of json.routes) result.revision += 1
      await route.fulfill({ response, json })
    })
    await trigger(page).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("button", { name: /Apple TV/ }).click()
    await dialog.getByText("Switching…").waitFor()
    assert.equal(matches().length, 0)
    await dialog.getByRole("button", { name: /Work laptop/ }).click()
    await dialog.getByText(/The route changed/).waitFor()
    assert.equal(await dialog.getByText(/Current route test/).count(), 0)
  } finally { await close() }
})
