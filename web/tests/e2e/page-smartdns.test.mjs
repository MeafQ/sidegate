// Network routing from the Dashboard to Traffic: made on a bridge over any Exit, switched, edited, and its DNS checked from this
// device where its route has domains.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { parseEntry } from "../../shared/route-entry.ts"
import { BR0, server, slotView, source } from "./fake-daemon.mjs"
import { cardWords, chooseConnection, connectionKind, creates, daemon, addConnection, ENGINES, open, opened, pressOver, requests, saveButton, servePage, tile, toast, until } from "./page-harness.mjs"
import { addAllow, allowBox, chips, pasteAllow, pickSome, scopeBlock } from "./allow-field.mjs"

servePage()

const DEFAULT = { ...BR0, ipv6: true, network: "Default" }
const IOT = { name: "br10", address: "10.0.10.1", prefix: "10.0.10.0/24", ipv6: false, network: "IoT" }
const BARE = { name: "br20", address: "10.0.20.1", prefix: "10.0.20.0/24", ipv6: false }
const DIRECT = { kind: "direct" }
const BLOCK = { kind: "block" }
const AMS = { kind: "server", server: "l-ams" }
const POOL = { kind: "group", group: "all-aurora" }
const HOUR = 3_600_000
const on = (route) => ({ kind: "route", route })
const rule = (id, exit, ...inline) => ({ id, inline: inline.map((entry) => parseEntry(entry).at), refs: [], exit })
const route = (id, name, rules, exit = DIRECT) => ({ id, revision: 1, name, default: exit, rules })

/** Routes of domains, IPs or both over Direct, two whose default is a server, and two sources, on a gateway of three bridges, and EU on
 * none of them. */
function seed({ slots = [] } = {}) {
  const proxied = AMS
  const oslo = server("b-osl", "Oslo", "NO", 30, { source: "borealis" })
  daemon.set({
    catalogue: [server("l-ams", "Amsterdam", "NL", 15), server("l-fra", "Frankfurt", "DE", 9), server("l-par", "Paris", "FR", 19), oslo],
    sources: new Map([["aurora", source(1)], ["borealis", { ...source(1), id: "borealis", name: "Borealis", firstChoice: "b-osl", order: ["b-osl"], resolved: ["b-osl"], stored: 1 }]]),
  })
  daemon.set({ routes: new Map([
    route("home", "Home", [rule("ads", { kind: "block" }, "ads.example"), rule("video", proxied, "video.example")]),
    route("mixed", "Mixed", [rule("m1", proxied, "work.example", "203.0.113.0/24")]),
    route("ranges", "Ranges", [rule("r1", proxied, "198.51.100.0/24")]),
    route("shared", "Shared", [rule("s1", DIRECT, "cdn.example"), rule("s2", { kind: "block" }, "203.0.113.0/24")]),
    route("away", "Away", [rule("a1", DIRECT, "bank.example")], proxied),
    route("rest", "Rest", [rule("e1", BLOCK, "203.0.113.0/24")], proxied),
  ].map((r) => [r.id, r])) })
  daemon.setGateway({ interfaces: [DEFAULT, IOT, BARE] })
  const at = (i) => new Date(Date.now() + i * 1000).toISOString()
  daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ...slots.map((slot, i) => [slot.id, { ...slot, createdAt: at(i + 1) }])]) })
}
const dns = (id, name, { at = DEFAULT, allow = [], exit = on("home") } = {}) =>
  slotView(id, 1, { name, exit, ingress: { kind: "smartDns", interfaces: [at].flat().map((bridge) => bridge.name), allow } }, new Map(daemon.routes().map((r) => [r.id, r])))
/** One Network routing, "Home DNS", on br0 over Home unless `at` and `exit` say. */
function seedOne(options) {
  seed()
  seed({ slots: [dns("dns", "Home DNS", options)] })
}

const newDialog = (page) => page.getByRole("dialog", { name: "New network", exact: true, includeHidden: true })
const networksOf = (dialog) => dialog.getByRole("combobox", { name: /^(Networks|Сети)$/, includeHidden: true })
/** Leaves the dialog on the networks named alone. */
async function choose(page, dialog, ...names) {
  await networksOf(dialog).click()
  const clear = opened(page).getByRole("button", { name: "Clear", exact: true })
  if (await clear.isEnabled()) await clear.click()
  for (const name of names) await page.getByRole("option", { name }).click()
  await page.keyboard.press("Escape")
  await opened(page).waitFor({ state: "detached" })
}
const words = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim()
const result = (dialog) => dialog.locator("[data-slot=dns-result]")
async function settingsOf(page, name = "Home DNS") {
  await tile(page, name).locator("[data-slot=smartdns-settings]").click()
  const dialog = page.getByRole("dialog", { name: `Settings of ${name}`, includeHidden: true })
  await dialog.waitFor()
  return dialog
}
const exitOf = (page, name = "Home DNS") => tile(page, name).getByRole("combobox", { name: `Exit of ${name}` })
/** Picks the option of `value` in the menu `exit` opens, for `hold` unless that is for good. */
async function pick(page, exit, value, hold = null) {
  await exit.click()
  const menu = opened(page)
  await menu.locator("[cmdk-list]").waitFor()
  if (hold !== null) await menu.getByRole("radiogroup", { name: "Switch for" }).getByRole("radio", { name: hold, exact: true }).click()
  await menu.locator(`[cmdk-item][data-value="${value}"]`).click()
  await menu.waitFor({ state: "detached" })
}
const limitsOf = (card) => card.locator("[data-slot=smartdns-limits]")
/** Every Exit a menu offers here: Direct, Block, each route, group, source, All servers and each server. */
const EVERY_EXIT = ["direct", "block", "route:home", "route:mixed", "route:ranges", "route:shared", "route:away", "route:rest", "group:all-aurora", "all", "source:aurora", "source:borealis", "server:l-ams", "server:l-fra", "server:l-par", "server:b-osl"].toSorted()
const offered = (page) => opened(page).locator("[cmdk-item]").evaluateAll((els) => els.filter((el) => el.getAttribute("aria-disabled") !== "true").map((el) => el.getAttribute("data-value")).toSorted())
/** The checks' host exists nowhere, so the browser's lookup of it fails at once, as it does on a real gateway once it was heard. */
const probes = () => daemon.log().filter((r) => r.path.includes("/dns-probe"))

describe("Network routing", () => {
  for (const engine of ENGINES) test(`clearing Networks keeps the dialog, trigger and open choices in place (${engine})`, async () => {
    seed()
    daemon.setGateway({ interfaces: [DEFAULT] })
    for (const [width, height] of [[1280, 900], [1280, 370], [390, 740]]) {
      const { page, close } = await open("", { width, height, touch: width < 600, engine })
      try {
        await page.emulateMedia({ reducedMotion: "reduce" })
        await page.addStyleTag({ content: "::-webkit-scrollbar { width: 15px } ::-webkit-scrollbar-thumb { background: gray }" })
        await chooseConnection(page, "Network")
        const dialog = newDialog(page)
        const trigger = networksOf(dialog)
        await trigger.click()
        const menu = opened(page)
        const option = menu.getByRole("option", { name: /Default/ })
        await option.waitFor()
        const positions = async () => {
          await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
          return Promise.all([dialog, trigger, option].map(async (el) => {
            const { x, y, width } = await el.boundingBox()
            return { x, y, width }
          }))
        }
        const before = await positions()
        await menu.getByRole("button", { name: "Clear", exact: true }).click()
        await dialog.locator("[id$='networks-error']").filter({ hasText: "Required" }).waitFor()
        assert.deepEqual(await positions(), before, `${width}×${height} showing the error`)
        await option.click()
        await dialog.locator("[id$='networks-error']").waitFor({ state: "detached" })
        assert.deepEqual(await positions(), before, `${width}×${height} clearing the error`)
      } finally { await close() }
    }
  })

  for (const engine of ENGINES) for (const touch of [false, true]) {
    test(`outside presses dismiss only the active form picker (${engine}, ${touch ? "touch" : "mouse"})`, async () => {
      seedOne({ allow: ["192.168.1.0/27"] })
      const { page, close } = await open("", { engine, touch, width: touch ? 390 : 1280 })
      try {
        await chooseConnection(page, "Network")
        const dialog = newDialog(page)
        await choose(page, dialog, /Default/)
        const label = dialog.locator("label").filter({ hasText: /^Networks$/ })
        const networks = networksOf(dialog)
        const press = (x, y) => touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y)
        const closed = () => page.locator("[data-slot=popover-content]").waitFor({ state: "detached" })
        const settled = (locator) => locator.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
        await settled(dialog)
        // The modal picker blocks its neighbours, so aim at their positions in the form.
        const text = await label.boundingBox()
        const box = await networks.boundingBox()
        const x = text.x + text.width / 2
        const y = text.y + text.height / 2
        const beside = text.x + text.width + 20
        assert.ok(beside < box.x + box.width, "the label leaves space beside its text")
        await page.mouse.click(beside, y)
        assert.equal(await networks.getAttribute("aria-expanded"), "false", "blank space beside the label is inert")
        for (const [left, top] of [[x, y], [beside, y], [box.x + 20, box.y + box.height / 2]]) {
          await allowBox(dialog).click()
          await settled(opened(page))
          await press(left, top)
          await closed()
          assert.equal(await networks.getAttribute("aria-expanded"), "false")
        }
        await press(x, y)
        await opened(page).getByRole("option", { name: /Default/ }).waitFor()
        await page.keyboard.press("Escape")
        await closed()
        await until(() => networks.evaluate((el) => el === document.activeElement), "Escape returns focus to Networks")
        await dialog.getByText("Exit", { exact: true }).click()
        await opened(page).locator('[data-value="direct"]').waitFor()
        await settled(opened(page))
        await press(5, 5)
        await closed()
        assert.ok(await dialog.isVisible(), "the form stays open")
      } finally { await close() }
    })
  }

  test("network details fit short screens and scroll inside the card", async () => {
    seed()
    for (const [width, locale, words] of [
      [360, "ru-RU", "Проксируемый трафик идёт мимо паузы клиентов, правил Policy Table и CyberSecure IDS/IPS"],
      [640, "en-US", "Proxied traffic skips client Pause, Policy Table rules, and CyberSecure IDS/IPS"],
      [1280, "en-US", "Proxied traffic skips client Pause, Policy Table rules, and CyberSecure IDS/IPS"],
    ]) {
      const { page, close } = await open("", { width, height: 280, locale })
      try {
        await page.locator("[data-slot=add-connection]").click()
        await page.locator("[data-add=smartDns]").click()
        await page.locator("[data-slot=connection-details]").hover()
        const tip = page.locator("[role=tooltip]")
        await tip.getByText(words, { exact: true }).waitFor()
        const box = await tip.boundingBox()
        assert.ok(box.x >= 16 && box.x + box.width <= width - 16 && box.y >= 15 && box.y + box.height <= 265, JSON.stringify(box))
        assert.ok(await tip.evaluate((el) => el.scrollWidth <= el.clientWidth))
        if (width === 360) {
          await tip.hover()
          await tip.evaluate((el) => { el.scrollTop = el.scrollHeight })
          await until(() => tip.evaluate((el) => el.scrollTop > 0), "the notes scroll inside their card")
        }
      } finally { await close() }
    }
  })

  test("Add offers it with the bridges left, on Direct until any Exit is picked; its name follows UniFi's network", async () => {
    seed()
    const { page, close } = await open("")
    try {
      await addConnection(page).click()
      const menu = page.getByRole("menu")
      assert.deepEqual(await menu.locator("[data-add]").evaluateAll((els) => els.map((el) => el.getAttribute("data-add"))), ["smartDns", "client", "proxy", "forward", "gateway"])
      assert.equal(await menu.getByText("LAN", { exact: true }).count(), 0, "no LAN category heading")
      assert.equal(await words(connectionKind(page, "Network")), "Network No UniFi setup · faster, skips Policy Table", "no count before any Network exists")
      await connectionKind(page, "Network").click()
      const dialog = newDialog(page)
      await dialog.waitFor()
      const name = dialog.getByRole("textbox", { name: "Name" })
      assert.equal(await name.inputValue(), "Network 1")
      assert.equal(await words(networksOf(dialog)), "Choose networks")
      assert.equal(await dialog.getByRole("alert").count(), 0)
      await pressOver(dialog.getByRole("button", { name: "Create" }), networksOf(dialog))
      assert.deepEqual(await dialog.getByRole("alert").allInnerTexts(), ["Required"])
      assert.equal(await dialog.locator("[data-slot=scope-block]").count(), 0, "no clients to choose before a network")

      const exit = dialog.getByRole("combobox", { name: "Exit", exact: true })
      assert.equal(await words(exit), "Direct", "a Create alone takes no traffic")
      await exit.click()
      await opened(page).locator("[cmdk-list]").waitFor()
      assert.deepEqual(await offered(page), EVERY_EXIT)
      await opened(page).getByText("Mixed", { exact: true }).click()

      await choose(page, dialog, /IoT/)
      assert.equal(await name.inputValue(), "IoT", "the offered name follows the bridge")
      await choose(page, dialog, /br20/)
      assert.equal(await name.inputValue(), "Network 1", "a bridge UniFi doesn't name")
      await name.fill("Guests")
      await choose(page, dialog, /IoT/)
      assert.equal(await name.inputValue(), "Guests", "a name typed stays")

      assert.equal(await allowBox(dialog).count(), 0, "all of it needs no list")
      await pickSome(dialog, "IoT")
      await allowBox(dialog, "IoT").getByText("Add clients, IPs or ranges").click()
      const entry = opened(page).locator("[cmdk-input]")
      await entry.fill("10.0.10.5/24")
      await opened(page).getByRole("option", { name: "Add 10.0.10.0–.255" }).waitFor()
      assert.equal(await chips(dialog).count(), 0, "a masked network requires confirmation")
      await entry.fill("10.0.10.7")
      await entry.press("Enter")
      await page.keyboard.press("Escape")
      assert.equal(await dialog.locator("[id$='allow-note']").count(), 0, "no IPv6 on that VLAN")
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(JSON.parse(creates()[0].body), { name: "Guests", exit: on("mixed"), ingress: { kind: "smartDns", interfaces: ["br10"], allow: ["10.0.10.7/32"] } })

      const made = tile(page, "Guests")
      await page.getByRole("button", { name: "Networks 1", exact: true }).waitFor()
      const networks = made.locator("[data-slot=tile-networks]")
      assert.deepEqual([await words(networks), await cardWords(networks)], ["IoT 1 device", "IoT · br10\n10.0.10.7"])
      assert.equal(await limitsOf(made).count(), 0)
      assert.equal(await made.locator("[data-slot=smartdns-warning]").count(), 0)
      /* A scoped connection leaves every bridge available. */
      await addConnection(page).click()
      assert.equal(await words(connectionKind(page, "Network")), "Network No UniFi setup · faster, skips Policy Table")
      await page.keyboard.press("Escape")
      const settings = await settingsOf(page, "Guests")
      assert.equal(await words(chips(settings)), ".7")
      assert.equal(await settings.locator("[data-slot=dialog-description]").evaluate((el) => el.classList.contains("sr-only")), true, "no redundant subtitle in Settings header")
    } finally { await close() }
  })

  test("a typed name survives the first network choice even if it matches the suggestion", async () => {
    seed()
    const { page, close } = await open("")
    try {
      await chooseConnection(page, "Network")
      const dialog = newDialog(page)
      const name = dialog.getByRole("textbox", { name: "Name" })
      await name.fill("Home")
      await name.fill("Network 1")
      await choose(page, dialog, /IoT/)
      assert.equal(await name.inputValue(), "Network 1")
    } finally { await close() }
  })

  test("shared Network create and edit require clients and refuse claimed addresses", async () => {
    seedOne({ allow: ["192.168.1.0/27"] })
    daemon.setGateway({ interfaces: [DEFAULT] })
    const { page, close } = await open("")
    try {
      await chooseConnection(page, "Network")
      const dialog = newDialog(page)
      const create = dialog.getByRole("button", { name: "Create", exact: true })
      await dialog.getByRole("textbox", { name: "Name" }).fill("Desk")
      await allowBox(dialog).getByText("Add clients, IPs or ranges").waitFor()
      const well = dialog.locator("[data-slot=allow-box]")
      const ring = () => well.evaluate((el) => getComputedStyle(el).boxShadow)
      assert.equal(await allowBox(dialog).getAttribute("aria-invalid"), null)
      assert.equal(await ring(), "none")
      await pressOver(create, allowBox(dialog))
      await allowBox(dialog).click()
      const menu = opened(page)
      const taken = menu.getByRole("group", { name: "In Home DNS" })
      for (const name of [/MacBook Pro/, /iPhone/]) assert.equal(await taken.getByRole("option", { name }).getAttribute("aria-disabled"), "true")
      const input = menu.locator("[cmdk-input]")
      for (const [typed, why] of [["192.168.1.7", "192.168.1.7 is already in Home DNS (192.168.1.0–.31)"], ["0-31", "192.168.1.0–.31 is already in Home DNS"]]) {
        await input.fill(typed)
        await input.press("Enter")
        await menu.getByText(why, { exact: true }).waitFor()
        assert.equal(await chips(dialog).count(), 0)
      }
      await pasteAllow(page, "192.168.1.7, 192.168.1.16/28")
      await menu.getByText(/^192\.168\.1\.7 is already in Home DNS .+ · 192\.168\.1\.16–\.31 is already in Home DNS/).waitFor()
      assert.equal(await input.inputValue(), "192.168.1.7, 192.168.1.16/28", "what was refused stays to be mended")
      assert.equal(await chips(dialog).count(), 0)
      await page.keyboard.press("Escape")
      await dialog.locator("[id$='allow-error']").filter({ hasText: "Required" }).waitFor()
      assert.equal(await allowBox(dialog).getAttribute("aria-invalid"), "true")
      assert.notEqual(await ring(), "none")
      await addAllow(page, dialog, "192.168.1.32/27")
      assert.equal(await allowBox(dialog).getAttribute("aria-invalid"), null)
      assert.equal(await ring(), "none")
      await create.click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(JSON.parse(creates()[0].body).ingress, { kind: "smartDns", interfaces: ["br0"], allow: ["192.168.1.32/27"] })
      const edit = await settingsOf(page, "Desk")
      const save = edit.getByRole("button", { name: "Save", exact: true })
      assert.equal(await words(chips(edit)), ".32–.63")
      await chips(edit).locator("button").click()
      await edit.locator("[id$='allow-error']").filter({ hasText: "Required" }).waitFor()
      await pressOver(save, allowBox(edit))
      await addAllow(page, edit, "192.168.1.89")
      await save.click()
      await edit.waitFor({ state: "hidden" })
      assert.deepEqual(daemon.slots().find((s) => s.name === "Desk").ingress.allow, ["192.168.1.89/32"])
    } finally { await close() }
  })

  test("a racing Network claim is refused under its networks and clients", async () => {
    seed()
    const { page, close } = await open("")
    try {
      await chooseConnection(page, "Network")
      const dialog = newDialog(page)
      await choose(page, dialog, /Default/)
      await pickSome(dialog)
      await addAllow(page, dialog, "192.168.1.23")
      daemon.set({ slots: new Map([...daemon.slots().map((s) => [s.id, s]), ["office", dns("office", "Office", { allow: ["192.168.1.0/26"] })]]) })
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await dialog.locator("[id$='allow-error']").filter({ hasText: /Some clients already/ }).waitFor()
      assert.equal(await words(chips(dialog)), ".23", "the draft stays")
      await scopeBlock(dialog, "br0").locator("[data-slot=taken]").getByText(/Office/).waitFor()
      assert.equal(creates()[0].status, 409)
      assert.equal(await dialog.locator("[id$='networks-error']").count(), 0)
    } finally { await close() }
  })

  for (const locale of ["en-US", "ru-RU"]) {
    test(`shared Network choices and claimed clients fit 320px and 360px in ${locale}`, async () => {
      seed()
      const name = "Studio".repeat(8)
      seed({ slots: [dns("first", name, { allow: ["192.168.1.0/27"] }), dns("second", "Office", { allow: ["192.168.1.32/27"] }), dns("whole", name + " LAN", { at: IOT, exit: DIRECT })] })
      const { page, close } = await open("", { width: 320, height: 800, locale, touch: true })
      const fit = async () => {
        await page.evaluate(() => document.fonts.ready)
        for (const width of [320, 360]) {
          await page.setViewportSize({ width, height: 800 })
          assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll("[role=dialog], [data-slot=scope-card], [data-slot=allow-box], [data-slot=popover-content], [cmdk-item], [cmdk-list]")]
            .filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent)), [], String(width))
        }
      }
      try {
        await page.locator("[data-slot=add-connection]").tap()
        await page.locator("[data-add=smartDns]").tap()
        const dialog = page.getByRole("dialog")
        await networksOf(dialog).tap()
        const row = opened(page).getByRole("option", { name: /Default/ })
        assert.match(await words(row), /Studio.*Office/)
        assert.notEqual(await row.getAttribute("aria-disabled"), "true")
        const held = opened(page).getByRole("option", { name: /IoT/ })
        assert.equal(await held.getAttribute("aria-disabled"), "true")
        assert.match(await words(held), locale === "ru-RU" ? /Занята · Studio/ : /Full · Studio/)
        await fit()
        await row.tap()
        await fit()
        await page.keyboard.press("Escape")
        await dialog.locator("[data-slot=occupancy]").waitFor()
        await fit()
        await dialog.locator("[data-slot=allow-box] [data-part=matches]").tap()
        await opened(page).getByRole("group", { name: /Studio/ }).getByRole("option", { name: /iPhone/ }).waitFor()
        await fit()
      } finally { await close() }
    })
  }

  test("whole-network connections hold their bridges through a racing create and disable Add when full", async () => {
    seedOne()
    const { page, close } = await open("")
    try {
      await chooseConnection(page, "Network")
      const dialog = newDialog(page)
      assert.equal(await words(networksOf(dialog)), "Choose networks", "two are free")
      await networksOf(dialog).click()
      const held = page.getByRole("option", { name: /Default/ })
      assert.equal(await held.getAttribute("aria-disabled"), "true")
      assert.match(await words(held), /Full · Home DNS$/)
      await held.click({ force: true })
      assert.equal(await held.getAttribute("aria-checked"), "false")
      await opened(page).getByRole("button", { name: "Select all available", exact: true }).click()
      assert.equal(await words(networksOf(dialog)), "IoT, br20", "all but the one held")
      await page.getByRole("option", { name: /br20/ }).click()
      await page.keyboard.press("Escape")

      /* Another writer takes the bridge before the page hears of it. */
      daemon.set({ slots: new Map([...daemon.slots().map((s) => [s.id, s]), ["other", dns("other", "Other", { at: IOT })]]) })
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await dialog.getByText(/Network already routed|Other already routes IoT/).waitFor()
      assert.equal(creates()[0].status, 409)
      await page.keyboard.press("Escape")

      daemon.set({ slots: new Map([...daemon.slots().map((s) => [s.id, s]), ["last", dns("last", "Last", { at: BARE })]]) })
      await page.reload()
      await addConnection(page).click()
      const kind = connectionKind(page, "Network")
      assert.equal(await kind.getAttribute("aria-disabled"), "true")
      assert.match(await words(kind), /Full · 3 of 3/)
      assert.notEqual(await connectionKind(page, "Proxy").getAttribute("aria-disabled"), "true", "the LAN's other places are free")
    } finally { await close() }
  })

  for (const [value, exit, shown, limits] of [
    ["direct", DIRECT, "Direct", null], ["block", BLOCK, "Block", "IPv6 blocked"], ["server:l-ams", AMS, "Amsterdam", "IPv6 blocked"],
    ["group:all-aurora", POOL, "All Aurora", "IPv6 blocked"], ["source:borealis", { kind: "source", source: "borealis" }, "Borealis", "IPv6 blocked"], ["all", { kind: "all" }, "All servers", "IPv6 blocked"],
    ["route:away", on("away"), "Away", "IPv6 blocked"], ["route:ranges", on("ranges"), "Ranges", "IPv4 only"],
  ]) {
    test(`is made on ${shown}, and its tile says so with no warning`, async () => {
      seed()
      const { page, close } = await open("")
      try {
        await chooseConnection(page, "Network")
        const dialog = newDialog(page)
        await choose(page, dialog, /Default/)
        if (value !== "direct") await pick(page, dialog.getByRole("combobox", { name: "Exit", exact: true }), value)
        assert.equal(await dialog.getByRole("alert").count(), 0)
        await dialog.getByRole("button", { name: "Create", exact: true }).click()
        await dialog.waitFor({ state: "hidden" })
        assert.deepEqual([creates()[0].status, JSON.parse(creates()[0].body).exit], [200, exit])
        const card = tile(page, "Default")
        assert.equal(await words(exitOf(page, "Default")), shown)
        if (limits === null) assert.equal(await limitsOf(card).count(), 0, "an inert one limits nothing")
        else assert.equal(await words(limitsOf(card)), limits)
        assert.deepEqual([await card.getAttribute("data-warns"), await card.getAttribute("data-failed"), await card.locator("[data-slot=smartdns-warning]").count()], [null, null, 0])
      } finally { await close() }
    })
  }

  test("an Exit gone before Create is refused under the Exit", async () => {
    seed()
    const { page, close } = await open("")
    try {
      await chooseConnection(page, "Network")
      const dialog = newDialog(page)
      await choose(page, dialog, /Default/)
      await pick(page, dialog.getByRole("combobox", { name: "Exit", exact: true }), "route:rest")
      await page.route("**/api/slots/*", (r) => r.fulfill({ status: 404, headers: { "Sidegate-Revision": "1" }, json: { kind: "validation", reason: "routeGone", message: "That route is gone." } }))
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await dialog.locator("[data-slot=field]").filter({ has: page.getByRole("combobox", { name: "Exit", exact: true }) }).getByRole("alert").waitFor()
      assert.equal(await toast(page, "").count(), 0)
    } finally { await close() }
  })

  test("its tile switches it to any Exit, for good and for a while, and its dot is its Exit's", async () => {
    seedOne()
    const { page, close } = await open("")
    try {
      const card = tile(page, "Home DNS")
      const isOn = (exit) => until(() => JSON.stringify(daemon.slot("dns").exit) === JSON.stringify(exit), JSON.stringify(exit))
      const look = async () => [await card.getAttribute("data-warns"), await card.getAttribute("data-failed")]
      await exitOf(page).click()
      await opened(page).locator("[cmdk-list]").waitFor()
      assert.deepEqual(await offered(page), EVERY_EXIT)
      await page.keyboard.press("Escape")
      await opened(page).waitFor({ state: "detached" })

      await pick(page, exitOf(page), "server:l-ams")
      await isOn(AMS)
      await until(async () => (await words(exitOf(page))) === "Amsterdam", "the tile's Exit")
      await until(async () => (await words(limitsOf(card))) === "IPv6 blocked", "its default is off Direct")
      await pick(page, exitOf(page), "block")
      await isOn(BLOCK)
      await card.getByRole("img", { name: "Block", exact: true }).waitFor()
      assert.deepEqual(await look(), [null, null], "Block on purpose is no fault")
      await pick(page, exitOf(page), "direct")
      await isOn(DIRECT)
      await card.getByRole("img", { name: "Direct", exact: true }).waitFor()
      await limitsOf(card).waitFor({ state: "detached" })
      assert.deepEqual(await look(), [null, null])

      await pick(page, exitOf(page), "group:all-aurora", "1h")
      await isOn(POOL)
      assert.deepEqual(daemon.slot("dns").revert.exit, DIRECT)
      const timer = card.locator("[data-slot=timer-segment]")
      await timer.waitFor()
      await timer.click()
      await page.locator("[data-close]").filter({ hasText: "Revert to Direct" }).click()
      await isOn(DIRECT)
      await timer.waitFor({ state: "detached" })

      /* Its server offline is its own fault, and red. */
      await pick(page, exitOf(page), "server:l-ams")
      await isOn(AMS)
      const down = { kind: "down", reason: "confirmedDead" }
      daemon.changeSlot("dns", { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null, runtime: { ...daemon.slot("dns").runtime, applied: down } })
      await until(async () => (await card.getAttribute("data-failed")) === "true", "red while its server is down")
    } finally { await close() }
  })

  test("its settings move the bridge and narrow its clients, warning where IPv6 gets past", async () => {
    seedOne()
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page)
      const save = dialog.getByRole("button", { name: "Save", exact: true })
      assert.equal(await save.isDisabled(), true, "nothing changed")
      await pickSome(dialog)
      await addAllow(page, dialog, "192.168.1.0/25\n192.168.1.128/26")
      assert.equal(await words(chips(dialog)), ".0–.191", "what touches is one range")
      assert.equal(await words(dialog.locator("[id$='allow-note']")), "IPv6 traffic on Default stays on UniFi.")
      const verify = dialog.locator("[data-slot=smartdns-verify]")
      assert.equal(await verify.isDisabled(), true, "a check is of what is stored")
      await dialog.getByText("Save your changes first").waitFor()

      await page.keyboard.press("Escape")
      const ask = page.getByRole("alertdialog")
      await ask.waitFor()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await save.click()
      await dialog.waitFor({ state: "hidden" })
      const edit = requests("PUT", "api/slots/dns")[0]
      assert.equal(edit.ifMatch, '"1"')
      assert.deepEqual(JSON.parse(edit.body), { kind: "setIngress", ingress: { kind: "smartDns", interfaces: ["br0"], allow: ["192.168.1.0/25", "192.168.1.128/26"] } })

      const card = tile(page, "Home DNS")
      assert.equal(await words(card.locator("[data-slot=tile-networks]")), "Default .0–.191")
      await card.locator("[data-slot=tile-scope] [data-slot=smartdns-warning]").waitFor()
      assert.equal(await limitsOf(card).count(), 0)
      assert.equal(await card.getAttribute("data-warns"), "true")
      /* The warning itself opens the settings. */
      await card.getByRole("button", { name: "IPv6 bypass. Open settings of Home DNS" }).click()
      await dialog.waitFor()
      await choose(page, dialog, /IoT/)
      assert.equal(await dialog.locator("[id$='allow-note']").count(), 0, "IoT has no IPv6 to get past it")
      await save.click()
      await until(async () => (await words(card.locator("[data-slot=tile-networks]"))) === "IoT · br10", "moved")
      assert.equal(await card.locator("[data-slot=smartdns-warning]").count(), 0)
      assert.equal(await card.getAttribute("data-warns"), null)
    } finally { await close() }
  })

  test("what gets past it over IPv6 follows its Exit and its allow list", async () => {
    seedOne({ exit: AMS })
    const { page, close } = await open("")
    try {
      const card = tile(page, "Home DNS")
      const shows = (limits, warning, why) => until(async () => {
        const said = (await limitsOf(card).allInnerTexts()).map((s) => s.replace(/\s+/g, " ").trim())[0] ?? null
        const warned = await card.locator("[data-slot=smartdns-warning]").evaluateAll((els) => els[0]?.getAttribute("data-warning") ?? null)
        return said === limits && warned === warning
      }, `${limits} with ${warning}: ${why}`)
      await shows("IPv6 blocked", null, "the whole VLAN's")
      const allow = (...networks) => daemon.changeSlot("dns", { ingress: { ...daemon.slot("dns").ingress, allow: networks } })
      const to = (exit) => daemon.changeSlot("dns", { exit, status: { direct: "direct", block: "block" }[exit.kind] ?? "serving" })
      allow("192.168.1.0/25")
      await shows(null, "ipv6Bypass", "an IPv6 client can't be allowed")
      to(BLOCK)
      await shows(null, "ipv6Bypass", "Block too")
      to(DIRECT)
      await shows(null, null, "nothing to get past")
      daemon.changeSlot("dns", { exit: on("ranges"), status: "direct" })
      await shows("IPv4 only", null, "its IPs are IPv4 by design")
      daemon.changeSlot("dns", { exit: on("home"), status: "direct" })
      await shows(null, "ipv6Bypass", "its domains")
      daemon.changeSlot("dns", { exit: on("away"), status: "serving" })
      allow()
      await shows("IPv6 blocked", null, "a route off Direct")
      daemon.changeSmartDns("dns", { ipv6Nat: false })
      await shows(null, "ipv6Nat", "its DNS alone")
      await card.getByText("IPv6 DNS bypass", { exact: true }).waitFor()
      daemon.changeSmartDns("dns", { ipv6Bridge: false })
      await shows(null, null, "an IPv4-only VLAN shows no IPv6 badge")
    } finally { await close() }
  })

  for (const [name, exit, notes] of [
    ["a server", AMS, []],
    ["Block", BLOCK, []],
    ["a route of IPs over a server", on("rest"), []],
    ["a route of IPs over Direct", on("ranges"), ["IP rules match IPv4 only. IPv6 stays Direct."]],
    ["Direct", DIRECT, []],
  ]) {
    test(`on ${name} its settings omit redundant live status when healthy, with no DNS to check`, async () => {
      seedOne({ exit })
      daemon.changeSmartDns("dns", { contentFiltering: true, ipv6Nat: false })
      const { page, close } = await open("")
      try {
        const dialog = await settingsOf(page)
        const live = dialog.locator("[data-slot=smartdns-live]")
        assert.equal(await live.count(), 0, "no DNS section")
        assert.deepEqual(await dialog.locator("[id$='networks-note']").allInnerTexts(), notes)
        await pickSome(dialog)
        await addAllow(page, dialog, "192.168.1.0/25")
        const passes = exit.kind !== "direct" && exit.route !== "ranges"
        assert.equal(await dialog.locator("[id$='allow-note']").count(), passes ? 1 : 0, "IPv6 gets past an allow list only where it would be taken")
        if (exit === AMS) {
          daemon.changeSlot("dns", { status: "failed", downReason: "confirmedDead" })
          await until(async () => (await dialog.locator("[data-slot=smartdns-status]").getAttribute("data-tone")) === "bad", "an offline default reports a system fault")
        }
      } finally { await close() }
    })
  }

  test("Test from this device says which address asked, over each family, and stops once both are seen", async () => {
    seedOne()
    daemon.setDnsHits({ ipv4: "192.168.1.23", ipv6: "fd00::23" })
    const { page, close } = await open("")
    const looked = []
    await page.route("https://*.check.sidegate.internal/**", (r) => { looked.push(r.request().url()); return r.abort() })
    try {
      const dialog = await settingsOf(page)
      assert.equal(await dialog.locator("[data-slot=smartdns-status]").count(), 0, "healthy DNS check omits redundant ready line")
      await dialog.getByRole("heading", { name: "DNS check", exact: true }).waitFor()
      assert.equal(await result(dialog).count(), 0)
      assert.doesNotMatch(await words(dialog), /connections|IPv4 DNS|IPv6 DNS/)
      assert.equal(probes().length, 0)
      await dialog.getByRole("button", { name: "Test from this device" }).click()
      await result(dialog).getByRole("button", { name: /Verified · IPv4 \+ IPv6.*192\.168\.1\.23.*fd00::23/ }).waitFor()
      assert.equal(looked.length, 1, "the browser looked the name up once")
      assert.match(looked[0], /^https:\/\/[0-9a-f]{16}\.check\.sidegate\.internal\/$/)
      const start = requests("POST", "api/slots/dns/dns-probe")
      assert.deepEqual(start.map((r) => r.body), ["{}"])
      const reads = probes().length
      await page.waitForTimeout(900)
      assert.equal(probes().length, reads, "a check that is done reads no more")

      /* A result belongs to this dialog only. */
      await page.keyboard.press("Escape")
      await settingsOf(page)
      assert.equal(await result(dialog).count(), 0)
    } finally { await close() }
  })

  test("a saved network or allow-list change clears this device’s verification", async () => {
    seedOne()
    daemon.setDnsHits({ ipv4: "192.168.1.23", ipv6: "fd00::23" })
    const { page, close } = await open("")
    await page.route("https://*.check.sidegate.internal/**", (r) => r.abort())
    try {
      const dialog = await settingsOf(page)
      for (const change of [{ interfaces: ["br10"] }, { allow: ["10.0.10.15/32"] }]) {
        await dialog.getByRole("button", { name: "Test from this device" }).click()
        const verified = dialog.locator("[data-slot=dns-result][data-state=verified]")
        await verified.waitFor()
        daemon.changeSlot("dns", { ingress: { ...daemon.slot("dns").ingress, ...change } })
        await verified.waitFor({ state: "detached" })
        assert.equal(await dialog.locator("[data-state=verified]").count(), 0)
        daemon.setDnsHits({ ipv4: "10.0.10.15", ipv6: null })
      }
    } finally { await close() }
  })

  test("a timed-out DNS check can only be retried with the saved settings", async () => {
    seedOne()
    const { page, close } = await open("")
    await page.route("**/api/slots/dns/dns-probe", (route) => route.abort("timedout"))
    try {
      const dialog = await settingsOf(page)
      const verify = dialog.getByRole("button", { name: "Test from this device" })
      const retry = dialog.getByRole("button", { name: "Retry", exact: true })
      await verify.click()
      await retry.waitFor()
      await pickSome(dialog)
      await addAllow(page, dialog, "192.168.1.23")
      await dialog.getByText("Save your changes first").waitFor()
      assert.equal(await verify.isDisabled(), true)
      assert.equal(await retry.isVisible(), false)
      await dialog.getByRole("radio", { name: "Whole network" }).click()
      await retry.waitFor()
    } finally { await close() }
  })

  test("Verify waits for IPv6 on another network after hearing IPv4 on an IPv4-only bridge", async () => {
    seedOne({ at: [DEFAULT, IOT] })
    daemon.setDnsHits({ ipv4: { bridge: "br10", clientIP: "10.0.10.15" }, ipv6: null })
    const { page, close } = await open("")
    await page.route("https://*.check.sidegate.internal/**", (r) => r.abort())
    let polls = 0
    await page.route("**/api/slots/dns/dns-probe/*", (r) => {
      if (++polls === 2) daemon.setDnsHits({ ipv6: { bridge: "br0", clientIP: "fd00::15" } })
      return r.continue()
    })
    try {
      const dialog = await settingsOf(page)
      await dialog.getByRole("button", { name: "Test from this device" }).click()
      await dialog.locator("[data-slot=dns-result][data-state=verified]").waitFor()
      assert.equal(polls, 2)
      await result(dialog).getByRole("button", { name: /IPv4 IoT · 10\.0\.10\.15.*IPv6 Default · fd00::15/ }).waitFor()
    } finally { await close() }
  })

  test("an unseen check says why: UniFi's filter answered, or the device is elsewhere; closing stops it", async () => {
    seedOne({ at: IOT })
    daemon.setDnsHits({ ipv4: null, ipv6: null })
    daemon.changeSmartDns("dns", { contentFiltering: true })
    const { page, close } = await open("")
    await page.route("https://*.check.sidegate.internal/**", (r) => r.abort())
    try {
      const card = tile(page, "Home DNS")
      await card.getByRole("button", { name: /^UniFi DNS filter active/ }).click()
      const dialog = page.getByRole("dialog", { name: "Settings of Home DNS" })
      await dialog.getByText(/content filtering may answer DNS first/).waitFor()
      await dialog.getByRole("button", { name: "Test from this device" }).click()
      await dialog.locator("[data-slot=dns-result][data-state=elsewhere]").waitFor()
      await result(dialog).getByRole("button", { name: /Intercepted elsewhere.*UniFi’s DNS filter likely answered/ }).waitFor()
      daemon.changeSmartDns("dns", { contentFiltering: false })
      await dialog.getByText(/content filtering may answer DNS first/).waitFor({ state: "hidden" })
      await dialog.getByRole("button", { name: "Test from this device" }).click()
      await dialog.locator("[data-slot=dns-result][data-state=missed]").waitFor()
      await result(dialog).getByRole("button", { name: /Not observed.*another VLAN, not in this connection’s clients, or using DoH/ }).waitFor()
      await dialog.getByRole("button", { name: "Test from this device" }).click()
      await dialog.locator("[data-slot=smartdns-verify][aria-busy=true]").waitFor()
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
      await page.waitForTimeout(400)
      const reads = probes().length
      await page.waitForTimeout(900)
      assert.equal(probes().length, reads, "a closed dialog reads no more")
    } finally { await close() }
  })

  test("a route of IPs alone has no DNS to check: made and edited with none of its warnings, and its check stops as its domains go", async () => {
    seed()
    const { page, close } = await open("")
    await page.route("https://*.check.sidegate.internal/**", (r) => r.abort())
    try {
      await chooseConnection(page, "Network")
      const dialog = newDialog(page)
      const exit = dialog.getByRole("combobox", { name: "Exit", exact: true })
      await choose(page, dialog, /Default/)
      const allowNote = dialog.locator("[id$='allow-note']")
      await pickSome(dialog)
      await addAllow(page, dialog, "192.168.1.0/25")
      assert.equal(await allowNote.count(), 0, "Direct leaves nothing to get past")
      await exit.click()
      await opened(page).getByText("Home", { exact: true }).click()
      await allowNote.waitFor()
      await exit.click()
      await opened(page).getByText("Ranges", { exact: true }).click()
      assert.equal(await allowNote.count(), 0, "no DNS for IPv6 to get past")
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      const [made] = creates()
      assert.deepEqual([made.status, JSON.parse(made.body).exit], [200, on("ranges")])

      const id = made.path.split("/").at(-1)
      daemon.changeSmartDns(id, { contentFiltering: true, ipv6Nat: false })
      const card = tile(page, "Default")
      await until(async () => (await words(card.locator("[data-slot=smartdns-limits]"))) === "IPv4 only", "its limits")
      assert.equal(await card.locator("[data-slot=smartdns-warning]").count(), 0)
      assert.equal(await card.getAttribute("data-warns"), null)

      const settings = await settingsOf(page, "Default")
      const live = settings.locator("[data-slot=smartdns-live]")
      assert.equal(await live.locator("[data-slot=smartdns-status]").count(), 0)
      const notes = settings.locator("[id$='networks-note']")
      assert.deepEqual(await notes.allInnerTexts(), ["IP rules match IPv4 only. IPv6 stays Direct."])
      const verify = live.locator("[data-slot=smartdns-verify]")
      const checked = result(settings)
      const unchecked = async (why) => assert.deepEqual([await verify.count(), await checked.count()], [0, 0], why)
      await unchecked("nothing to verify")
      await settings.getByRole("radio", { name: "Whole network" }).click()
      await unchecked("nor while it is edited")
      assert.equal(await settings.getByText("Save your changes first").count(), 0)
      await settings.getByRole("button", { name: "Save", exact: true }).click()
      await settings.waitFor({ state: "hidden" })
      assert.deepEqual(daemon.slot(id).ingress.allow, [])
      await until(async () => (await words(card.locator("[data-slot=tile-networks]"))) === "Default · br0", "open to the VLAN")
      assert.equal(await words(limitsOf(card)), "IPv4 only")
      daemon.changeSmartDns(id, { proxyReady: false })
      await card.getByText("Routing active · Proxy waiting").waitFor()
      daemon.changeSmartDns(id, { proxyReady: true, dnsReady: false })
      await card.getByText("Routing not active").waitFor()
      assert.equal(probes().length, 0, "no check is ever asked for")

      /* Its route gains a Direct domain above the range, then loses it while a check runs. */
      daemon.changeSmartDns(id, { dnsReady: true, contentFiltering: false, ipv6Nat: true })
      daemon.setDnsHits({ ipv4: null, ipv6: null })
      const ranges = daemon.route("ranges").rules
      daemon.changeRoute("ranges", { rules: [rule("r0", DIRECT, "cdn.example"), ...ranges] })
      await settingsOf(page, "Default")
      await verify.waitFor()
      assert.equal(await checked.count(), 0)
      assert.deepEqual(await notes.allInnerTexts(), ["IP rules match IPv4 only. IPv6 stays Direct."])
      assert.equal(await page.locator("[data-ingress=smartDns]").getAttribute("data-warns"), null, "which is no fault")
      await verify.click()
      await live.locator("[data-slot=smartdns-verify][aria-busy=true]").waitFor()
      daemon.changeRoute("ranges", { rules: ranges })
      await until(async () => (await verify.count()) === 0, "its check went with its domains")
      await unchecked("its check went with its domains")
      await page.waitForTimeout(400)
      const reads = probes().length
      await page.waitForTimeout(900)
      assert.equal(probes().length, reads, "and reads no more")
      assert.equal(await live.getByRole("status").count(), 0)
    } finally { await close() }
  })

  test("in Russian it is named alike on the Dashboard, in Add and its dialog, and on Traffic", async () => {
    seedOne({ exit: on("ranges") })
    const { page, close } = await open("", { locale: "ru-RU" })
    try {
      await page.getByRole("button", { name: "Сети 1", exact: true }).waitFor()
      await page.getByRole("img", { name: "Сеть", exact: true }).waitFor()
      await page.locator("[data-slot=smartdns-settings]").click()
      const dialog = page.getByRole("dialog")
      await dialog.getByText("IP-правила действуют только для IPv4. IPv6 идёт напрямую.", { exact: true }).waitFor()
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
      await page.locator("[data-slot=add-connection]").click()
      const kind = page.locator("[data-add=smartDns]")
      assert.match(await words(kind), /^Сеть\s+1 из 3/)
      await kind.click()
      await page.getByRole("dialog", { name: "Новая сеть", exact: true }).waitFor()

      await page.goto(`${daemon.url}traffic`)
      await page.getByRole("button", { name: "Закрыть соединения" }).click()
      assert.match(await words(page.getByRole("alertdialog")), /1 сеть/)

      daemon.changeSlot("dns", { exit: AMS, status: "serving" })
      await page.goto(daemon.url)
      await page.getByText("IPv6 заблокирован", { exact: true }).waitFor()
      await page.locator("[data-slot=smartdns-settings]").click()
      assert.equal(await dialog.locator("[data-slot=smartdns-live]").count(), 0, "no boilerplate status section on healthy catch-all")
    } finally { await close() }
  })

  test("the tile is red while it doesn't intercept and amber while its proxy waits", async () => {
    seedOne()
    const { page, close } = await open("")
    try {
      const card = tile(page, "Home DNS")
      await card.waitFor()
      daemon.changeSmartDns("dns", { proxyReady: false })
      await card.getByText("Routing active · Proxy waiting").waitFor()
      assert.equal(await card.getAttribute("data-warns"), "true")
      assert.equal(await card.getAttribute("data-failed"), null)
      const now = daemon.slot("dns")
      daemon.changeSmartDns("dns", { dnsReady: false, proxyReady: false })
      daemon.changeSlot("dns", { runtime: { ...now.runtime, errorCode: "smart_dns_routing" } })
      await card.getByText("Traffic redirect failed").waitFor()
      assert.equal(await card.getAttribute("data-failed"), "true")
      const dialog = await settingsOf(page)
      assert.equal(await words(dialog.locator("[data-slot=smartdns-status]")), "Traffic redirect failed")
    } finally { await close() }
  })

  test("Traffic shows a name blocked at DNS, TCP and UDP blocked by IP, and the TCP it proxied, and closes Network routing's connections", async () => {
    seedOne()
    daemon.changeRoute("home", { rules: [...daemon.route("home").rules, rule("range", { kind: "block" }, "203.0.113.0/24")] })
    daemon.set({ activity: { tcpAvailable: true, items: [{ slot: "dns", network: "tcp", destination: "video.example:443", clientIP: "192.168.1.31", flows: 2 }] } })
    const { page, close } = await open("traffic")
    try {
      await page.getByRole("button", { name: "Record", exact: true }).click()
      await until(() => daemon.recording()?.state === "recording", "recording")
      const iphone = { slot: "dns", clientIP: "192.168.1.31", clientName: "iPhone" }
      daemon.recordHit({ ...iphone, network: "dns", protocol: "dns", destination: "ads.example", rule: "ads", exit: { kind: "block" } })
      daemon.recordHit({ ...iphone, destination: "video.example:443", protocol: "tls", rule: "video", exit: { kind: "server", server: "l-ams" }, up: 900, down: 12_400 })
      daemon.recordHit({ ...iphone, destination: "203.0.113.12:8443", rule: "range", exit: { kind: "block" } })
      daemon.recordHit({ ...iphone, network: "udp", destination: "203.0.113.12:5353", rule: "range", exit: { kind: "block" } })
      const row = (name) => page.locator("[data-slot=traffic-row]").filter({ hasText: name })
      const blocked = row("ads.example")
      await blocked.waitFor()
      const told = await words(blocked)
      assert.match(told, /ads\.example/)
      assert.doesNotMatch(told, /ads\.example:/, "a name has no port")
      assert.match(told, /Blocked at DNS/)
      assert.match(told, /Block/)
      assert.equal(await blocked.locator("[data-slot=transferred-total]").count(), 0)
      assert.match(await words(blocked.locator("td").last()), /^—$/)
      await blocked.locator("[data-slot=route-match]").click()
      assert.equal(await page.locator("[data-slot=route-row][data-matched=true]").getAttribute("data-route"), "ads")
      await page.keyboard.press("Escape")
      const matched = page.locator("[data-slot=route-row][data-matched=true]")
      await matched.waitFor({ state: "detached" })
      for (const [destination, network] of [["203.0.113.12:8443", "TCP"], ["203.0.113.12:5353", "UDP"]]) {
        const ranged = row(destination)
        await ranged.waitFor()
        const shown = await words(ranged)
        assert.ok(shown.includes(`${destination} ${network} `), `${shown}: its address and port over its network alone`)
        assert.match(shown, /Block/)
        assert.doesNotMatch(shown, /Blocked at DNS/)
        assert.equal(await ranged.locator("[data-slot=transferred-total]").count(), 0)
        assert.equal(await words(ranged.locator("td").last()), "—")
        await ranged.locator("[data-slot=route-match]").click()
        assert.equal(await matched.getAttribute("data-route"), "range")
        await page.keyboard.press("Escape")
        await matched.waitFor({ state: "detached" })
      }
      const proxied = row("video.example")
      assert.match(await words(proxied), /TCP · TLS/)

      await page.getByRole("button", { name: "Filter", exact: true }).click()
      const pick = opened(page).locator('[data-pick="slot:dns"]')
      assert.equal(await pick.locator("[data-entity=smartDns]").count(), 1, "Network routing's own mark")
      await pick.click()
      await page.getByRole("button", { name: "Close connections" }).click()
      const ask = page.getByRole("alertdialog")
      assert.match(await words(ask), /Proxied connections on Home DNS will disconnect\. Direct traffic and DNS continue\./)
      await ask.getByRole("button", { name: "Close connections", exact: true }).click()
      await toast(page, "Closed 2 connections").waitFor()
      assert.deepEqual(daemon.closedFlows(), [{ slot: "dns", clientIP: "" }])
    } finally { await close() }
  })

  test("Traffic keeps a historical Block hit off the new split route’s default", async () => {
    seedOne()
    daemon.changeRoute("home", { default: BLOCK })
    daemon.changeRoute("mixed", { name: "New split" })
    const { page, close } = await open("traffic")
    try {
      await page.getByRole("button", { name: "Record", exact: true }).click()
      await until(() => daemon.recording()?.state === "recording", "recording")
      const client = { slot: "dns", clientIP: "192.168.1.31" }
      daemon.recordHit({ ...client, destination: "203.0.113.12:8443", exit: BLOCK })
      const old = page.locator("[data-slot=traffic-row]").filter({ hasText: "203.0.113.12:8443" })
      await old.getByRole("button", { name: "Everything else · Home" }).waitFor()
      daemon.changeSlot("dns", { exit: on("mixed"), status: "direct" })
      daemon.recordHit({ ...client, destination: "work.example:443", rule: "m1", exit: AMS })
      await page.getByRole("button", { name: /Rule 1 .* · New split/ }).waitFor()
      assert.match(await words(old), /Block/)
      assert.equal(await old.locator("[data-slot=route-match]").count(), 0)
    } finally { await close() }
  })

  test("a route it uses is edited as any other and links back to its tile", async () => {
    seedOne()
    const { page, close } = await open("routes/home")
    try {
      await page.getByRole("combobox", { name: /Everything else/ }).first().click()
      await opened(page).getByText("Block", { exact: true }).click()
      await saveButton(page).click()
      await until(() => daemon.route("home").default.kind === "block", "stored")
      assert.equal(await toast(page, "").count(), 0)
      await page.getByRole("link", { name: "Home DNS" }).click()
      const card = tile(page, "Home DNS")
      await until(async () => await limitsOf(card).count() > 0 && (await words(limitsOf(card))) === "IPv6 blocked", "its tile follows")
      assert.equal(await card.getAttribute("data-warns"), null)
    } finally { await close() }
  })

  test("a route's delete repoints it to any other Exit, then takes the route", async () => {
    seedOne()
    const { page, close } = await open("routes/home")
    try {
      await page.getByRole("button", { name: "Delete Home" }).click()
      const ask = page.getByRole("alertdialog")
      const remove = ask.getByRole("button", { name: "Delete", exact: true })
      const exit = ask.getByRole("combobox", { name: "Exit of Home DNS" })
      await exit.click()
      await opened(page).locator("[cmdk-list]").waitFor()
      assert.deepEqual(await offered(page), EVERY_EXIT.filter((value) => value !== "route:home"))
      await opened(page).locator('[cmdk-item][data-value="server:l-ams"]').click()
      await until(() => remove.isEnabled(), "nothing else is on it")
      assert.deepEqual(daemon.slot("dns").exit, AMS)
      await remove.click()
      await until(() => daemon.route("home") === undefined, "the route is gone")
    } finally { await close() }
  })

  test("LAN listeners name UniFi's network in the form and on the tile", async () => {
    seed({ slots: [slotView("socks", 1, { name: "Laptop proxy", exit: DIRECT, ingress: { kind: "proxy", interfaces: ["br10"], port: 1080, allow: [], username: "", udp: true } }),
      slotView("bare", 1, { name: "Bare proxy", exit: DIRECT, ingress: { kind: "proxy", interfaces: ["br20"], port: 1080, allow: [], username: "", udp: true } })] })
    const { page, close } = await open("")
    try {
      assert.equal(await words(tile(page, "Laptop proxy").locator("[data-slot=tile-networks]")), "IoT · br10")
      assert.equal(await tile(page, "Bare proxy").locator("[data-slot=tile-networks]").count(), 0, "UniFi names it nothing")
      await chooseConnection(page, "Port forward")
      await page.getByRole("dialog").getByRole("combobox", { name: "Networks" }).click()
      assert.deepEqual((await page.getByRole("option").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim()), ["Default · br0 192.168.1.0/24", "IoT · br10 10.0.10.0/24", "br20 10.0.20.0/24"])
    } finally { await close() }
  })

  test("each network's client picker adds its own fixed and dynamic IPs, and an address of another network is refused", async () => {
    seedOne({ at: [DEFAULT, IOT], allow: ["192.168.1.14/32"] })
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page)
      const [allow, iot] = ["br0", "br10"].map((bridge) => scopeBlock(dialog, bridge).locator("[data-chip]"))
      await until(async () => (await words(allow)) === "MacBook Pro .14", "a stored address by its device's name")
      assert.deepEqual([await iot.count(), await dialog.getByText("Required", { exact: true }).count()], [0, 0], "nothing is asked of a stored list on opening")
      await allowBox(dialog, "Default").click()
      const menu = opened(page)
      const laptop = menu.getByRole("option", { name: /MacBook Pro/ })
      await laptop.waitFor()
      assert.equal(await laptop.getAttribute("aria-checked"), "true")
      const phone = menu.getByRole("option", { name: /iPhone/ })
      assert.equal(await phone.getAttribute("aria-checked"), "false")
      await menu.getByText("· IP may change", { exact: true }).waitFor()
      await laptop.click()
      assert.equal(await allow.count(), 0)
      await laptop.click()
      assert.equal(await words(allow), "MacBook Pro .14")
      assert.equal(await dialog.getByRole("button", { name: "Save", exact: true, includeHidden: true }).isDisabled(), true, "ended where it began")
      await laptop.click()
      await phone.click()
      assert.equal(await phone.getAttribute("aria-checked"), "true")
      assert.equal(await words(allow), "iPhone .31")
      await menu.getByRole("option", { name: /NAS.*Offline/ }).click()
      const input = menu.locator("[cmdk-input]")
      await input.fill("10.0.10.0/24")
      await menu.getByText("10.0.10.0/24 is on IoT", { exact: true }).waitFor()
      await input.press("Enter")
      assert.equal(await allow.count(), 2)
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })
      await pressOver(dialog.getByRole("button", { name: "Save", exact: true }), allowBox(dialog, "IoT"))
      await scopeBlock(dialog, "br10").getByText("Required", { exact: true }).waitFor()
      await scopeBlock(dialog, "br10").getByRole("radio", { name: "Whole network" }).click()
      assert.equal(await words(dialog.locator("[id$='allow-note']")), "IPv6 traffic on Default stays on UniFi.")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(daemon.slot("dns").ingress.allow, ["10.0.10.0/24", "192.168.1.20/32", "192.168.1.31/32"])
    } finally { await close() }
  })

  test("a fifth network lowers the client limit without dropping the draft", async () => {
    seedOne()
    const more = [30, 40].map((id) => ({ name: "br" + id, address: `10.0.${id}.1`, prefix: `10.0.${id}.0/24`, ipv6: false }))
    daemon.changeHost({ interfaces: [DEFAULT, IOT, BARE, ...more] })
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page)
      await pickSome(dialog)
      await allowBox(dialog).click()
      /* Every other address, so each stays a client of its own. */
      await pasteAllow(page, Array.from({ length: 65 }, (_, i) => "192.168.1." + (2 * i + 1)).join("\n"))
      const menu = opened(page)
      const over = "That needs 65 entries, 64 at most. Use fewer or rounder ranges."
      await menu.getByText(over, { exact: true }).waitFor()
      const input = menu.locator("[cmdk-input]")
      assert.equal(await input.inputValue(), "192.168.1.129")
      await input.press("Enter")
      await menu.getByText(over, { exact: true }).waitFor()
      await input.clear()
      const nas = menu.getByRole("option", { name: /NAS/ })
      const phone = menu.getByRole("option", { name: /iPhone/ })
      await nas.click()
      await menu.getByText(over, { exact: true }).waitFor()
      assert.equal(await nas.getAttribute("aria-checked"), "false")
      await phone.click()
      assert.equal(await phone.getAttribute("aria-checked"), "false", "one let go")
      await nas.click()
      assert.equal(await nas.getAttribute("aria-checked"), "true", "makes room for another")
      await page.keyboard.press("Escape")
      const well = dialog.locator("[data-slot=match-well]")
      assert.ok(await well.evaluate((el) => el.scrollHeight > el.clientHeight))
      assert.equal(await chips(dialog).count(), 64)
      await networksOf(dialog).click()
      await opened(page).getByRole("button", { name: "Select all", exact: true }).click()
      await page.keyboard.press("Escape")
      const error = dialog.locator("#" + (await networksOf(dialog).getAttribute("id")).replace(/networks$/, "allow-error"))
      await error.getByText("That needs 68 entries, 51 at most. Use fewer or rounder ranges.", { exact: true }).waitFor()
      assert.equal(await chips(dialog).count(), 64)
      await networksOf(dialog).click()
      for (const network of [/IoT/, /br20/, /br30/, /br40/]) await page.getByRole("option", { name: network }).click()
      await page.keyboard.press("Escape")
      await error.waitFor({ state: "detached" })
      assert.equal(await chips(dialog).count(), 64)
    } finally { await close() }
  })

  test("one takes several networks at once, each with clients of its own", async () => {
    seed()
    const { page, close } = await open("")
    try {
      await chooseConnection(page, "Network")
      const dialog = newDialog(page)
      const name = dialog.getByRole("textbox", { name: "Name", includeHidden: true })
      const create = dialog.getByRole("button", { name: "Create", exact: true })
      await networksOf(dialog).click()
      await opened(page).getByRole("button", { name: "Select all", exact: true }).click()
      assert.equal(await words(networksOf(dialog)), "3 networks")
      assert.equal(await name.inputValue(), "Network 1", "no one network's name")
      assert.equal(await page.getByRole("option", { name: /Default/ }).getAttribute("aria-checked"), "true")
      await page.keyboard.press("Escape")
      await choose(page, dialog, /Default/)
      assert.equal(await name.inputValue(), "Default")
      await pickSome(dialog)
      await addAllow(page, dialog, "192.168.1.7")
      await networksOf(dialog).click()
      await page.getByRole("option", { name: /IoT/ }).click()
      await page.keyboard.press("Escape")
      await pickSome(dialog, "IoT")
      await addAllow(page, dialog, "0-127", "IoT")
      assert.deepEqual(await Promise.all(["br0", "br10"].map((bridge) => words(scopeBlock(dialog, bridge).locator("[data-chip]")))), [".7", ".0–.127"])
      await create.click()
      await dialog.waitFor({ state: "hidden" })
      const body = JSON.parse(creates()[0].body)
      assert.deepEqual([creates()[0].status, body], [200, { name: "Network 1", exit: DIRECT, ingress: { kind: "smartDns", interfaces: ["br0", "br10"], allow: ["10.0.10.0/25", "192.168.1.7/32"] } }])
      const networks = tile(page, "Network 1").locator("[data-slot=tile-networks]")
      assert.deepEqual([await words(networks), await cardWords(networks)], ["Default 1 device, IoT .0–.127", "Default · br0\n192.168.1.7\nIoT · br10\n10.0.10.0–.127"])
    } finally { await close() }
  })

  test("on several networks one that fails turns it amber by name, all of them red, and a warning names whose it is", async () => {
    seedOne({ at: [DEFAULT, IOT, BARE] })
    const { page, close } = await open("")
    try {
      const card = tile(page, "Home DNS")
      const warning = card.locator("[data-slot=smartdns-warning]")
      const look = async () => [await card.getAttribute("data-warns"), await card.getAttribute("data-failed")]
      await card.getByText("3 networks", { exact: true }).waitFor()
      assert.equal(await warning.count(), 0)
      daemon.changeSmartDns("dns", { contentFiltering: true }, "br10")
      await card.getByText("IoT · UniFi DNS filter active", { exact: true }).waitFor()
      daemon.changeSmartDns("dns", { proxyReady: false }, "br0")
      await card.getByText("Default · Routing active · Proxy waiting", { exact: true }).waitFor()
      assert.equal(await words(warning), "IoT · UniFi DNS filter active")
      daemon.changeSmartDns("dns", { proxyReady: true }, "br0")
      daemon.changeSmartDns("dns", { errorCode: "smart_dns_routing" }, "br20")
      await card.getByText("br20 · Traffic redirect failed", { exact: true }).waitFor()
      assert.equal(await limitsOf(card).count(), 0)
      assert.deepEqual(await look(), ["true", null])
      assert.equal(await page.locator("[data-slot=offline-summary]").count(), 0, "two of three still route")

      await warning.click()
      const dialog = page.getByRole("dialog", { name: "Settings of Home DNS" })
      const status = dialog.locator("[data-slot=smartdns-status]")
      assert.equal(await words(status), "br20 · Traffic redirect failed")
      assert.equal(await status.getAttribute("data-tone"), "warn")
      assert.equal(await dialog.locator("[data-bridge]:not([data-slot=scope-block])").count(), 0)
      const note = dialog.locator("[id$='networks-note']")
      await note.getByText(/^IoT · UniFi’s content filtering may answer DNS first/).waitFor()
      assert.equal(await networksOf(dialog).getAttribute("aria-invalid"), null)
      await choose(page, dialog, /Default/)
      await note.waitFor({ state: "detached" })
      await choose(page, dialog, /Default/, /IoT/, /br20/)
      daemon.changeSmartDns("dns", { errorCode: "interface_down" }, "br10")
      await note.getByText("IoT · Interface down").waitFor()
      daemon.changeSmartDns("dns", { errorCode: "smart_dns_routing" }, "br0")
      await until(async () => (await status.getAttribute("data-tone")) === "bad", "none left")
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(await look(), [null, "true"])
      await page.locator("[data-slot=offline-summary]").waitFor({ state: "attached" })
    } finally { await close() }
  })

  test("Verify hears any of its networks and says which, leaving the rest unverified", async () => {
    seedOne({ at: [DEFAULT, IOT] })
    daemon.setDnsHits({ ipv4: { bridge: "br10", clientIP: "10.0.10.15" }, ipv6: null })
    const { page, close } = await open("")
    await page.route("https://*.check.sidegate.internal/**", (r) => r.abort())
    try {
      const dialog = await settingsOf(page)
      assert.equal(await dialog.locator("[data-bridge]:not([data-slot=scope-block]), [data-family]").count(), 0)
      await dialog.getByRole("button", { name: "Test from this device" }).click()
      await result(dialog).getByRole("button", { name: /Verified · IPv4.*IoT · 10\.0\.10\.15/ }).waitFor()
      assert.doesNotMatch(await result(dialog).textContent(), /Default|IPv6/)
    } finally { await close() }
  })

  for (const [theme, locale, width] of [["light", "en-US", 360], ["dark", "ru-RU", 360], ["light", "en-US", 320], ["dark", "ru-RU", 320]]) {
    test(`on several networks fits ${width}px in ${locale}: the tile, the DNS check and the list of networks`, async () => {
      seedOne({ at: [DEFAULT, IOT, BARE] })
      daemon.setGateway({ interfaces: [DEFAULT, { ...IOT, network: "Guests and visitors of the house" }, BARE] })
      daemon.changeSmartDns("dns", { errorCode: "smart_dns_routing" }, "br10")
      daemon.changeSmartDns("dns", { contentFiltering: true }, "br0")
      daemon.setDnsHits({ ipv4: "192.168.1.23", ipv6: "fd00:1234:5678:9abc:def0:1234:5678:9abc" })
      const { page, close } = await open("", { width, height: 780, theme, locale, touch: true })
      await page.route("https://*.check.sidegate.internal/**", (r) => r.abort())
      const fits = async (what) => {
        await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)))
        assert.deepEqual(await page.evaluate(() => {
          const doc = document.documentElement
          return [...document.querySelectorAll("[data-ingress=smartDns], [role=dialog], [data-slot=dns-result], [data-slot=popover-content]")]
            .filter((el) => { const { left, right } = el.getBoundingClientRect(); return el.scrollWidth > el.clientWidth + 1 || left < -1 || right > doc.clientWidth + 1 })
            .map((el) => `${el.outerHTML.slice(0, 90)}: ${el.scrollWidth} > ${el.clientWidth}`)
            .concat(doc.scrollWidth > doc.clientWidth ? [`the page is ${doc.scrollWidth}px wide`] : [])
        }), [], what)
      }
      try {
        const card = page.locator("[data-ingress=smartDns]")
        await card.waitFor()
        await fits("the tile")
        await card.locator("[data-slot=smartdns-settings]").tap()
        const dialog = page.getByRole("dialog")
        const check = dialog.locator("[data-slot=smartdns-live]")
        assert.equal(await check.evaluate((el) => el.querySelector("h3").clientHeight <= el.querySelector("button").clientHeight), true, "one DNS check line")
        await dialog.locator("[data-slot=smartdns-verify]").tap()
        await dialog.locator("[data-slot=dns-result][data-state=verified]").waitFor()
        assert.doesNotMatch(await words(dialog), /connections|соединени/)
        assert.equal(await result(dialog).getByRole("button").evaluate((button) => button.clientHeight < 44), true, "one result line")
        await fits("the DNS check")
        await networksOf(dialog).tap()
        await page.getByRole("option").first().waitFor()
        await fits("the list of networks")
      } finally { await close() }
    })
  }

  for (const [theme, locale, width, touch, exit] of [
    ["dark", "ru-RU", 360, true, on("mixed")], ["light", "en-US", 390, true, on("shared")], ["dark", "en-US", 1280, false, on("mixed")], ["light", "ru-RU", 360, true, on("ranges")],
    ["dark", "en-US", 360, true, AMS], ["light", "ru-RU", 360, true, POOL], ["dark", "ru-RU", 360, true, { kind: "all" }], ["dark", "ru-RU", 360, true, DIRECT], ["light", "en-US", 360, true, BLOCK], ["light", "ru-RU", 360, true, on("away")],
  ]) {
    test(`fits ${width}px in ${theme}, ${locale}, on ${exit.route ?? exit.kind}: the tile, both dialogs and the menu, each control named`, async () => {
      seedOne({ allow: ["192.168.1.0/25"], exit })
      daemon.changeSlot("dns", { revert: { exit: on("home"), at: new Date(Date.now() + 4 * HOUR).toISOString() } })
      daemon.changeSmartDns("dns", { contentFiltering: true, proxyReady: false })
      const { page, close } = await open("", { width, height: 780, theme, locale, touch })
      const sound = async (where) => {
        const problems = await page.evaluate(() => {
          const said = []
          const doc = document.documentElement
          if (doc.scrollWidth > doc.clientWidth) said.push(`the page is ${doc.scrollWidth}px wide`)
          const [status, verify] = ["smartdns-status", "smartdns-verify"].map((slot) => document.querySelector(`[data-slot=${slot}]`)?.lastChild)
          if (status && verify) {
            const words = document.createRange()
            words.selectNodeContents(status.parentElement)
            const [a, b] = [words.getBoundingClientRect(), verify.closest("button").getBoundingClientRect()]
            if (a.right > b.left && b.right > a.left && a.bottom > b.top && b.bottom > a.top) said.push("Verify covers the status")
          }
          const root = document.querySelector("[role=dialog]") ?? document.querySelector("[data-ingress=smartDns]")
          if (root.scrollWidth > root.clientWidth + 1) said.push(`its box overflows: ${root.scrollWidth} > ${root.clientWidth}`)
          for (const el of root.querySelectorAll("button, [role=combobox], input, textarea, a")) {
            const { left, right } = el.getBoundingClientRect()
            if (left < -1 || right > doc.clientWidth + 1) said.push(`off screen: ${el.outerHTML.slice(0, 80)}`)
            if (!(el.getAttribute("aria-label") || el.textContent.trim() || el.labels?.length)) said.push(`no name: ${el.outerHTML.slice(0, 80)}`)
          }
          return said
        })
        assert.deepEqual(problems, [], where)
      }
      const press = (locator) => (touch ? locator.tap() : locator.click())
      try {
        const card = page.locator("[data-ingress=smartDns]")
        await card.waitFor()
        await sound("the tile")
        await press(card.locator("[data-slot=smartdns-settings]"))
        const dialog = page.getByRole("dialog")
        await dialog.locator("[data-slot=smartdns-form]").waitFor()
        await sound("the settings")
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "hidden" })
        await press(page.locator("[data-slot=add-connection]"))
        await press(page.locator("[data-add=smartDns]"))
        await dialog.locator("[data-slot=smartdns-form]").waitFor()
        await sound("a new one")
      } finally { await close() }
    })
  }
})
