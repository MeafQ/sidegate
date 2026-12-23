// The page end to end against the fake daemon: the board, its slots and the Dashboard around it.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { allowBox, chips, closePicker } from "./allow-field.mjs"
import { DEMO_CONSOLES, seedDemo } from "./demo-seed.mjs"
import { BR0, gatewayRow, library, manualList, routeOf, rule, server, slotView, source } from "./fake-daemon.mjs"
import {
  servePage, addConnection, addMenu, assertRight, assertUnder, chooseConnection, connectionKind, auroraWithDown, BASE, board, boxOf, card, cardWords, creates, daemon, dot, draftGroup, ENGINES, fading, freeze, holdWrites, hoverCard, linesOf, nav,
  newSlot, open, opened, pressOver, readsAnswered, requests, rowOf, saveBar, seedTroubled, shownWords, thaw, tickedOf, tile, toast,
  toneOf, underPointer, until, weekButton,
} from "./page-harness.mjs"

servePage()

/** A console that can run listeners alone. */
const LOST = { network: { supported: false, missing: ["xt_TPROXY"] }, vpnClient: { supported: false, missing: ["wireguard"] }, gateway: { supported: false, missing: ["xt_owner"] } }

/** Lists US streaming and Ads, pasted, and the route Home at sr-tv with `rules`, Everything else Direct. */
const US = { source: "us", slice: "" }
const ADS = { source: "ads", slice: "" }
const homeOf = (rules) => library([manualList("us", "US streaming"), manualList("ads", "Ads", "ads.example\n")], [routeOf("sr-tv", "Home", { kind: "direct" }, rules)])

const withUnifi = (id, rest = {}) => {
  const slot = daemon.slot(id)
  const slots = new Map([[id, { ...slot, unifi: { ...slot.unifi, known: true, client: "present", ...rest } }]])
  daemon.set({ slots })
}

const clients = (...names) => ({ known: true, limit: 8, foreign: names.map((name, i) => ({ id: `n${i}`, name, enabled: true })) })

/** The question a slot's trash asks. */
const asking = (page) => page.getByRole("alertdialog")

const createSlot = (page) => newSlot(page).getByRole("button", { name: "Create", exact: true })

/** Create a VPN Client with the defaults from the Add connection dialog. */
async function addCreated(page) {
  await chooseConnection(page, /VPN Client/)
  await createSlot(page).click()
}

/** The board's boxes: its tiles, never a group inside one, as a tile's Exit and its timer. */
const boxes = (page) => board(page).locator(":scope > li > [role=group]")

describe("the four bands of a connection tile", () => {
  const allow = ["192.168.1.10/32", "192.168.20.10/32"]
  const seed = () => {
    seedDemo(daemon)
    const slots = new Map(["dns", "eu", "socks", "nas"].map((id) => [id, daemon.slot(id)]))
    daemon.set({ slots, vpnClients: clients() })
  }
  const measure = (page) => boxes(page).evaluateAll((tiles) => tiles.map((tile) => {
    const box = (selector) => tile.querySelector(selector).getBoundingClientRect()
    const { top, height, bottom } = tile.getBoundingClientRect()
    const scope = box("[data-slot=tile-scope]")
    const exit = box("[role=combobox]")
    const line = box("[data-slot=slot-line]")
    return { kind: tile.dataset.ingress, top, height, scope: scope.top, scopeHeight: scope.height,
      exit: exit.top, exitBottom: exit.bottom, line: line.top, inset: bottom - line.bottom }
  }))
  const aligned = (row) => {
    for (const key of ["scope", "exit", "exitBottom", "line"]) {
      const positions = row.map((tile) => tile[key])
      assert.ok(Math.max(...positions) - Math.min(...positions) <= 1, `${key} in a row: ${positions}`)
    }
    for (const tile of row) {
      assert.equal(tile.scopeHeight, 28, tile.kind)
      assert.equal(tile.inset, 10, `${tile.kind} ends with only the card padding`)
    }
  }

  test("all five kinds align across rows and stay compact through Network warnings, failures and pending edits", async () => {
    seed()
    const { page, close } = await open("", { width: 1280 })
    try {
      await page.locator("[data-ingress=gateway]").waitFor()
      await page.evaluate(() => document.fonts.ready)
      const healthy = await measure(page)
      assert.deepEqual(healthy.map((t) => t.kind), ["smartDns", "vpnClient", "proxy", "forward", "gateway"])
      assert.equal(await boxes(page).locator("[data-slot=smartdns-warning]").count(), 0)
      const heights = healthy.map((t) => t.height)
      assert.ok(Math.max(...heights) - Math.min(...heights) <= 1, `healthy heights: ${heights}`)
      const rows = Object.values(Object.groupBy(healthy, (t) => t.top))
      assert.deepEqual(rows.map((row) => row.length), [3, 2])
      for (const row of rows) aligned(row)

      daemon.changeSlot("dns", { ingress: { ...daemon.slot("dns").ingress, allow } })
      await page.locator("[data-slot=smartdns-warning][data-warning=ipv6Bypass]").waitFor()
      const mixed = await measure(page)
      const first = mixed.filter((t) => t.top === mixed[0].top)
      assert.equal(first.length, 3)
      aligned(first)
      assert.deepEqual(mixed, healthy)
      assert.ok(mixed.every((t) => t.height === 157), JSON.stringify(mixed))
      daemon.changeSlot("dns", { ingressApplying: true })
      daemon.changeSmartDns("dns", { dnsReady: false })
      const tile = page.locator("[data-tile=dns]")
      await tile.getByText("Applying…").waitFor()
      assert.equal(await tile.getAttribute("data-failed"), null)
      daemon.changeSlot("dns", { ingressApplying: false })
      await tile.locator("[data-slot=slot-line]").getByText("Routing not active").waitFor()
      assert.deepEqual(await measure(page), healthy)
    } finally { await close() }
  })

  test("an occupied VPN Client tile matches the four-band height even when alone in a row", async () => {
    seedDemo(daemon)
    const slots = new Map(["dns", "eu"].map((id) => [id, daemon.slot(id)]))
    daemon.set({
      slots,
      vpnClients: {
        known: true,
        limit: 8,
        foreign: [
          { id: "n0", name: "Windscribe", enabled: true },
        ],
      },
    })
    for (const [touch, width, expected] of [[false, 1280, 157], [true, 320, 177]]) {
      const { page, close } = await open("", { touch, width, height: 844 })
      try {
        await page.getByRole("group", { name: "Windscribe" }).waitFor()
        await page.evaluate(() => document.fonts.ready)
        const heights = await boxes(page).evaluateAll((tiles) => tiles.map((t) => Math.round(t.getBoundingClientRect().height)))
        assert.deepEqual(heights, Array(4).fill(expected), `touch=${touch} width=${width}: ${heights}`)
      } finally { await close() }
    }
  })

  for (const locale of ["en-US", "ru-RU"]) {
    test(`a VPN Client says which routes fall back to the WAN, its tile no taller, in ${locale}`, async () => {
      seed()
      const ru = locale === "ru-RU"
      const guarded = [
        { name: "Guest network", kind: "static route", enabled: true, killSwitch: null },
        { name: "Old TV", kind: "traffic route", enabled: false, killSwitch: false },
        { name: "Office", kind: "traffic route", enabled: true, killSwitch: true },
      ]
      const route = (routes) => daemon.changeSlot("eu", { unifi: { ...daemon.slot("eu").unifi, routes } })
      route(guarded)
      for (const [touch, width, height] of [[false, 1280, 157], [true, 320, 177]]) {
        const { page, close } = await open("", { locale, touch, width, height: 844 })
        try {
          const eu = page.locator("[data-tile=eu]")
          const off = eu.locator("[data-slot=kill-switch]")
          await eu.waitFor()
          await page.evaluate(() => document.fonts.ready)
          assert.equal(await off.count(), 0, "a route with no Kill Switch, one turned off and one that has it on warn of nothing")
          assert.equal(await eu.getAttribute("data-warns"), null)
          route([...guarded, { name: "TV via EU", kind: "traffic route", enabled: true, killSwitch: false }])
          await off.waitFor()
          assert.equal(await off.innerText(), ru ? "Без Kill Switch" : "Kill Switch off")
          assert.equal(await eu.getAttribute("data-warns"), "true")
          assert.deepEqual(await eu.evaluate((tile) => [tile.offsetHeight, tile.scrollWidth - tile.clientWidth]), [height, 0])
          assert.deepEqual(await eu.locator("[data-slot=tile-scope]").evaluate((scope) => [...scope.querySelectorAll("span")].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.innerText)), [], "nothing on the line is cut")
          await off.click()
          const said = page.getByRole("dialog", { name: ru ? "Без Kill Switch" : "Kill Switch off" })
          assert.match(await said.innerText(), ru ? /через WAN[^]*Policy Table UniFi[^]*TV via EU/ : /out the WAN[^]*UniFi’s Policy Table[^]*TV via EU/)
          assert.doesNotMatch(await said.innerText(), /Office|Old TV|Guest network/)
          assert.equal(await said.getByRole("link").getAttribute("href"), "/network/default/settings")
          route(guarded)
        } finally { await close() }
      }
    })

    test(`all five tiles keep four bands through faults on narrow screens in ${locale}`, async () => {
      seed()
      daemon.failListener("socks", { br20: "port_busy" })
      daemon.failListener("nas", { br0: "interface_down" })
      daemon.changeSmartDns("dns", { contentFiltering: true })
      for (const touch of [false, true]) {
        const { page, close } = await open("", { locale, touch, width: 320, height: 844 })
        try {
          await page.locator("[data-ingress=gateway]").waitFor()
          await page.evaluate(() => document.fonts.ready)
          for (const width of [320, 360]) {
            await page.setViewportSize({ width, height: 844 })
            /* A fault's words take the lines they need: a tile is as much taller as its last line is. */
            const sizes = await page.locator("[data-tile]").evaluateAll((tiles) => tiles.map((tile) => [tile.offsetHeight - (tile.querySelector("[data-slot=slot-line]").offsetHeight - 28), tile.scrollWidth - tile.clientWidth]))
            assert.deepEqual(sizes, Array(5).fill([touch ? 177 : 157, 0]))
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
          }
        } finally { await close() }
      }
    })

    test(`a Network tile says whose DHCP hands out other DNS in ${locale}, only while its route matches domains`, async () => {
      seed()
      const words = locale === "ru-RU" ? "Свой DNS в DHCP" : "Custom DHCP DNS"
      const { exit, ingress } = daemon.slot("dns")
      daemon.changeSlot("dns", { ingress: { ...ingress, interfaces: ["br0", "br20"] } })
      const { page, close } = await open("", { locale })
      try {
        const dns = page.locator("[data-tile=dns]")
        const warning = dns.locator("[data-slot=smartdns-warning]")
        const warns = async (said) => {
          await until(async () => ((await warning.allInnerTexts())[0] ?? null) === said, `warns ${said}`)
          assert.equal(await dns.getAttribute("data-warns"), said === null ? null : "true")
        }
        await dns.waitFor()
        await warns(null)
        daemon.changeSmartDns("dns", { externalDns: ["1.1.1.1"] }, "br20")
        await warns(`IoT · ${words}`)
        daemon.changeSmartDns("dns", { externalDns: ["1.1.1.1", "8.8.8.8"], contentFiltering: true }, "br0")
        await warns(words)
        daemon.changeSlot("dns", { exit: { kind: "all" } })
        await warns(null)
        daemon.changeSlot("dns", { exit })
        await warns(words)
        daemon.changeSmartDns("dns", { externalDns: [], contentFiltering: false }, "br0")
        daemon.changeSmartDns("dns", { externalDns: [] }, "br20")
        await warns(null)
      } finally { await close() }
    })

    test(`each scope fits one line on a phone in ${locale}, including copy feedback beside the network`, async () => {
      seed()
      const slots = new Map(daemon.slots().map((slot) => [slot.id, slot]))
      const add = (id, ingress) => slots.set(id, slotView(id, 1, { name: id, exit: { kind: "direct" }, ingress }))
      add("single", { ...daemon.slot("socks").ingress, interfaces: ["br0"], port: 1081, username: "", udp: false })
      add("multi", { ...daemon.slot("nas").ingress, interfaces: ["br0", "br20"], port: 51820, target: "10.0.10.5", targetPort: 51820, network: "tcp,udp" })
      daemon.set({ slots })
      daemon.changeSlot("dns", { ingress: { ...daemon.slot("dns").ingress, allow } })
      daemon.changeSlot("nas", { ingress: { ...daemon.slot("nas").ingress, network: "udp" } })
      const { ingress } = daemon.gateway().row
      daemon.changeGateway({ ingress: { ...ingress, scope: { ...ingress.scope, talk: true } } })
      const { page, close } = await open("", { locale, width: 320, height: 844, touch: true })
      try {
        const ru = locale === "ru-RU"
        const scope = (id) => page.locator(`[data-tile=${id}] [data-slot=tile-scope]`)
        const protocol = (id) => scope(id).locator("[data-slot=listener-protocol]")
        await scope("gateway").waitFor()
        await page.evaluate(() => document.fonts.ready)
        assert.equal(await scope("gateway").innerText(), `${ru ? "Система" : "System"} · Protect, Talk`)
        assert.deepEqual(await scope("eu").locator("span").allTextContents(), ["Policy Table", "pxa1"])
        await scope("dns").locator("[data-slot=smartdns-warning][data-warning=ipv6Bypass]").waitFor()
        assert.equal(await scope("dns").locator("[data-slot=smartdns-limits]").count(), 0)
        assert.equal(await scope("socks").locator("[data-slot=listener-addresses]").innerText(), ":1080")
        assert.equal(await scope("socks").locator("[data-slot=tile-networks]").innerText(), "Default, IoT")
        assert.equal(await protocol("nas").innerText(), "UDP")
        assert.equal(await page.locator("[data-slot=tile-scope]").locator("xpath=descendant-or-self::*[@title]").count(), 0, "no words stand in a native tooltip, out of a finger's reach")
        assert.equal(await scope("multi").locator("[data-slot=listener-addresses]").innerText(), ":51820")
        assert.equal(await scope("multi").locator("[data-slot=listener-target]").textContent(), "10.0.10.5:51820")
        assert.equal(await protocol("multi").innerText(), "TCP+UDP")
        await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } }))
        for (const width of [320, 360, 304]) { // 304px leaves exactly 17rem for the tile.
          await page.setViewportSize({ width, height: 844 })
          await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
          const problems = await page.locator("[data-tile]").evaluateAll((tiles) => {
            const issues = document.documentElement.scrollWidth > innerWidth ? ["page"] : []
            for (const tile of tiles) {
              const scope = tile.querySelector("[data-slot=tile-scope]")
              if (tile.getBoundingClientRect().height !== 177) issues.push(`${tile.dataset.tile} height ${tile.getBoundingClientRect().height}`)
              if (scope.getBoundingClientRect().height !== 28) issues.push(`${tile.dataset.tile} wrapped`)
              for (const el of [tile, scope, ...scope.querySelectorAll("button, [data-slot=listener-target] > span, [data-slot=listener-protocol]")]) {
                const { left, right } = el.getBoundingClientRect()
                if (left < 0 || right > innerWidth || el.scrollWidth > el.clientWidth + 1) issues.push(`${tile.dataset.tile}: ${el.innerText}`)
              }
            }
            return issues
          })
          assert.deepEqual(problems, [], `${width}px`)
          const copy = scope("single").getByRole("button", { name: /^(Copy|Копировать)/ })
          // A tap can scroll the board. Measure movement within the scope itself.
          const neighbours = () => scope("single").evaluate((row) => {
            const frame = row.getBoundingClientRect()
            return [...row.querySelectorAll("[data-slot=tile-networks], [data-slot=listener-protocol]")].map((el) => {
              const { left, top, width, height } = el.getBoundingClientRect()
              return [left - frame.left, top - frame.top, width, height]
            })
          })
          const before = await neighbours()
          assert.equal(before.length, 2)
          await copy.tap()
          const feedback = copy.getByText(ru ? "Скопировано" : "Copied", { exact: true })
          await feedback.waitFor()
          const [words, area] = await Promise.all([feedback.boundingBox(), copy.boundingBox()])
          assert.ok(words.x >= area.x && words.x + words.width <= area.x + area.width, "the confirmation fits inside Copy")
          assert.deepEqual(await neighbours(), before)
        }
      } finally { await close() }
    })
  }
})

describe("the board", () => {
  test("a finger's tap on a tile's scope line says it whole: each network by its address, a forward's mapping, the apps and limits a phone cuts", async () => {
    seedDemo(daemon)
    const lan = (id, name, ingress) => slotView(id, 1, { name, exit: { kind: "direct" }, ingress: { interfaces: ["br0"], allow: [], ...ingress } })
    const allow = Array.from({ length: 12 }, (_, i) => `192.168.1.${20 + i}/32`)
    daemon.set({ slots: new Map([
      ["one", lan("one", "One", { kind: "smartDns", allow })],
      ["two", lan("two", "Two", { kind: "forward", interfaces: ["br0", "br20"], port: 2222, target: "192.168.1.20", targetPort: 22, network: "udp" })],
      ["three", lan("three", "Three", { kind: "proxy", port: 1080, username: "", udp: false })],
    ]) })
    daemon.changeSmartDns("one", { ipv6Blocked: true })
    const { ingress } = daemon.gateway().row
    daemon.changeGateway({ ingress: { ...ingress, scope: { protect: true, drive: true, access: true, talk: true, connect: true } } })
    const { page, close } = await open("", { locale: "ru-RU", width: 320, height: 844, touch: true })
    try {
      const at = (id, slot) => page.locator(`[data-tile=${id}] [data-slot=tile-scope] ${slot}`)
      await at("one", "[data-slot=tile-networks]").waitFor()
      await page.evaluate(() => document.fonts.ready)
      const said = {}
      for (const [what, control] of Object.entries({
        network: at("one", "[data-slot=tile-networks]"), limits: at("one", "[data-slot=smartdns-limits] button"), forward: at("two", "[data-slot=listener-target]"),
        proxy: at("three", "[data-slot=tile-networks]"), apps: at("gateway", "button"),
      })) said[what] = await cardWords(control, true)
      assert.deepEqual(said, {
        network: "Default · br0\n192.168.1.20, .21, .22, .23, .24, .25, .26, .27, .28, .29, .30, .31", limits: "IPv6 заблокирован", forward: "Default · br0\n192.168.1.1\nIoT · br20\n192.168.20.1\nUDP → 192.168.1.20:22",
        proxy: "Default · br0\n192.168.1.1", apps: "Система · Protect, Drive, Access, Talk, Connect",
      })
    } finally { await close() }
  })

  test("kind filters include UniFi clients, preserve an unfinished rename and clear when the last matching tile goes", async () => {
    seedDemo(daemon)
    const { page, close } = await open("")
    try {
      await page.getByRole("button", { name: "All 11", pressed: true }).waitFor()
      const proxy = tile(page, "Laptop proxy")
      await proxy.getByRole("img", { name: "Proxy", exact: true }).hover()
      await page.locator("[role=tooltip]").getByText("Proxy", { exact: true }).waitFor()
      await proxy.getByRole("button", { name: "Rename Laptop proxy" }).click()
      await proxy.getByRole("textbox").fill("New name")
      await page.getByRole("button", { name: "VPN Clients 7" }).click()
      assert.equal(await board(page).getByRole("listitem").count(), 8, "an unsaved rename stays visible under another filter")
      await tile(page, "Office WireGuard").waitFor()
      await page.getByRole("link", { name: "Settings", exact: true }).click()
      await asking(page).getByRole("button", { name: "Keep editing" }).click()
      assert.equal(await proxy.getByRole("textbox").evaluate((el) => el === document.activeElement), true, "Keep editing returns focus to the rename field, not the filter chip")
      assert.equal(await proxy.getByRole("textbox").inputValue(), "New name")
      await proxy.getByRole("textbox").press("Escape")
      assert.equal(await board(page).getByRole("listitem").count(), 7, "cancelling the rename hides the tile under the active filter")
      await page.getByRole("button", { name: "Proxies 1" }).click()
      await proxy.getByRole("button", { name: "Delete Laptop proxy" }).click()
      await asking(page).getByRole("button", { name: "Delete", exact: true }).click()
      await page.getByRole("button", { name: "All 10", pressed: true }).waitFor()
      assert.equal(await board(page).getByRole("listitem").count(), 10)
      assert.equal(await page.getByRole("button", { name: /^Proxies/ }).count(), 0)
    } finally { await close() }
  })

  test("all five kind filters, Add and inline rename fit narrow phones in both languages", async () => {
    seedDemo(daemon)
    for (const locale of ["en-US", "ru-RU"]) {
      const { page, close } = await open("", { locale, width: 320, height: 844, touch: true })
      try {
        const add = page.locator("[data-slot=add-connection]")
        await add.waitFor()
        await page.evaluate(() => document.fonts.ready)
        const controls = page.locator("main button[aria-pressed], [data-slot=add-connection]")
        assert.equal(await controls.count(), 7)
        const header = page.locator('[data-tile=socks] [data-slot=tile-header]')
        for (const [width, scale] of [[320, 100], [360, 100], [320, 150]]) {
          await page.setViewportSize({ width, height: 844 })
          await page.evaluate((scale) => { document.documentElement.style.fontSize = `${scale}%` }, scale)
          await until(() => page.evaluate(() => document.getAnimations().every((a) => !(a instanceof CSSTransition) || a.playState !== "running")), "controls settle")
          const fits = await controls.evaluateAll((buttons) => buttons.every((button) => {
            const { left, right } = button.getBoundingClientRect()
            return left >= 0 && right <= innerWidth && button.scrollWidth <= button.clientWidth + 1
          }))
          assert.ok(fits, `${locale} at ${width}px and ${scale}%`)
          await header.locator("[data-slot=name-edit] button").tap()
          await header.getByRole("textbox").fill("Very long connection name ".repeat(3))
          assert.equal(await header.locator("[data-slot=listener-settings]").isVisible(), false)
          assert.ok(await header.evaluate((el) => {
            const buttons = el.querySelectorAll("[data-slot=name-edit-row] button")
            return buttons.length === 2 && [...buttons].every((b) => b.getBoundingClientRect().right <= el.getBoundingClientRect().right)
              && el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth
          }))
          const before = await header.boundingBox()
          const field = header.getByRole("textbox")
          await field.fill("")
          assert.equal(await field.getAttribute("placeholder"), locale === "ru-RU" ? "Имя" : "Name")
          assert.deepEqual(await header.boundingBox(), before)
          await field.fill(daemon.slot("eu").name)
          const hint = header.getByRole("alert")
          assert.equal(await hint.locator("[aria-hidden]").innerText(), locale === "ru-RU" ? "Занято" : "In use")
          assert.deepEqual(await header.boundingBox(), before)
          const input = await field.boundingBox()
          const error = await hint.boundingBox()
          const group = await header.locator("[data-slot=input-group]").boundingBox()
          assert.ok(input.width >= 24 && input.x + input.width <= error.x && error.x + error.width <= group.x + group.width,
            `${locale} at ${width}px and ${scale}%: ${JSON.stringify({ input, error, group })}`)
          await field.press("Escape")
        }
      } finally { await close() }
    }
  })

  test("17. a tile per VPN Client: foreign ones first, read-only with real names, then our slots oldest first", async () => {
    const second = { ...slotView("a-later", 1, { name: "Second", exit: { kind: "group", group: "all-aurora" } }), createdAt: new Date(Date.now() + 60_000).toISOString() }
    second.unifi = { ...second.unifi, interface: "pxa2" }
    daemon.set({ slots: new Map([["a-later", second], ["eu", daemon.slot("eu")]]), vpnClients: clients("Office WireGuard") })
    const { page, close } = await open("")
    try {
      await board(page).getByText("Office WireGuard").waitFor()
      assert.equal(await boxes(page).count(), 3)
      assert.equal(await page.getByRole("button", { name: "All 3", exact: true }).count(), 0, "one kind needs no filters")
      const words = await boxes(page).allInnerTexts()
      assert.match(words[0], /^Office WireGuard/)
      assert.match(words[0], /Managed in UniFi/)
      assert.match(words[1], /^EU/, "the older slot first, though its id sorts later")
      assert.match(words[2], /^Second/)
      assert.equal(await boxes(page).nth(0).getByRole("combobox").count(), 0, "a foreign client takes no Exit")
      assert.equal(await boxes(page).nth(0).getByRole("button", { name: /^Rename/ }).count(), 0, "nor a name")
      await addConnection(page).waitFor()
      assert.doesNotMatch(await page.locator("body").innerText(), /VPN Clients \d|Serving \d|Attention|Healthy/)
      assert.equal(await page.getByRole("button", { name: "New VPN Client" }).count() + await page.getByRole("link", { name: "New VPN Client" }).count(), 0, "Add on the board is the only way to a slot")
    } finally {
      await close()
    }
  })

  test("17. a tile shows a status dot, name, Exit, active server and Ping, and no status in words", async () => {
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("Amsterdam").waitFor()
      const words = await box.innerText()
      for (const part of ["EU", "All Aurora", "Amsterdam", "15 / 21 ms"]) assert.ok(words.includes(part), `${part} in ${words}`)
      assert.doesNotMatch(words, /Serving/)
      assert.match(await dot(box, "Serving").getAttribute("class"), /bg-success/)
    } finally {
      await close()
    }
  })

  test("17. a serving slot's dot is its server's, the same as that server's row: red while it fails now", async () => {
    daemon.set({ catalogue: auroraWithDown("l-ams") })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("Amsterdam").waitFor()
      assert.match(await dot(box, "Serving · Offline").getAttribute("class"), /bg-destructive/)
      assert.equal(await box.getByRole("img", { name: "Offline", exact: true }).count(), 0, "the server line has no dot of its own")
      await page.goto(daemon.url + "servers")
      await rowOf(page, "Amsterdam").getByRole("img", { name: "Offline", exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. a serving slot whose server nothing probed lately reads Unchecked, the same as that server's row", async () => {
    const ams = server("l-ams", "Amsterdam", "NL", 15)
    daemon.set({ catalogue: [{ ...ams, health: { ...ams.health, current: false, checkedAt: new Date(Date.now() - 2 * 3600e3).toISOString() } }, server("l-fra", "Frankfurt", "DE", 9), server("l-par", "Paris", "FR", 19)] })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("Amsterdam").waitFor()
      const colour = await dot(box, "Serving · Unchecked · Last checked 2h ago").getAttribute("class")
      assert.equal(await dot(box, "Serving · Unchecked · Last checked 2h ago").locator("svg").count(), 1)
      assert.doesNotMatch(colour, /bg-success/)
      assert.equal(await box.getByRole("img", { name: "Unchecked", exact: true }).count(), 0, "the server line has no dot of its own")
      await page.goto(daemon.url + "servers")
      await rowOf(page, "Amsterdam").getByRole("button", { name: "Unchecked · Last checked 2h ago", exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. without a read of UniFi nothing reads as free, and Add still asks Go for a slot", async () => {
    const { page, close } = await open("")
    try {
      await board(page).waitFor()
      assert.equal(await page.getByLabel("Notices").count(), 0, "the board has no strip: the Add box stands for the positions UniFi wasn't read for")
      assert.doesNotMatch(await board(page).innerText(), /free/i, "nothing reads as free")
      await addCreated(page)
      const put = await until(() => daemon.log().find((r) => r.method === "PUT" && r.path.includes("api/slots/")), "the create")
      assert.equal(put.ifNoneMatch, "*")
      assert.deepEqual(JSON.parse(put.body), { name: "Client 1", exit: { kind: "source", source: "aurora" }, ingress: { kind: "vpnClient" } }, "a new slot starts on the first source with a working server")
      await tile(page, "Client 1").waitFor()
    } finally {
      await close()
    }
  })

  test("17. Go's capacity check has the last word on Add", async () => {
    const { page, close } = await open("")
    try {
      await addConnection(page).waitFor()
      await page.route("**/api/slots/*", (r) => r.fulfill({ status: 409, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "capacity", reason: "clientsFull", message: "Every VPN Client UniFi allows is in use." }) }))
      await addCreated(page)
      await toast(page, "limit reached").waitFor()
      assert.equal(daemon.slots().length, 1)
      assert.equal(await createSlot(page).isDisabled(), false, "Create takes a press again")
    } finally {
      await close()
    }
  })

  /** Holds the next slot write until it is released. */
  const heldWrite = async (page) => {
    let release
    const released = new Promise((r) => { release = r })
    await page.route("**/api/slots/*", async (route) => { await released; await route.continue().catch(() => {}) }, { times: 1 })
    return release
  }
  const onBox = (page) => addConnection(page).evaluate((el) => el === document.activeElement)
  const nameField = (page) => newSlot(page).getByRole("textbox", { name: "Name" })
  const exitField = (page) => newSlot(page).getByRole("combobox", { name: "Exit" })

  test("19. choosing VPN Client writes nothing and opens a new client dialog, the name it would get selected and the keys in it, on the first source with a working server; Create makes the slot, the dialog waiting until it lands, and the next Add offers the next name", async () => {
    const { page, close } = await open("")
    try {
      await addConnection(page).waitFor()
      await chooseConnection(page, /VPN Client/)
      await newSlot(page).waitFor()
      assert.equal(await asking(page).count(), 0, "no confirmation needed")
      assert.ok(await newSlot(page).isVisible(), "opens over the connection list")
      assert.equal(await nameField(page).inputValue(), "Client 1", "the name the slot would get")
      assert.equal(await nameField(page).evaluate((el) => el === document.activeElement && getSelection().toString() === el.value), true, "the keys in its name, all of it selected")
      assert.equal((await exitField(page).innerText()).trim(), "Aurora", "the first source with a working server")
      assert.deepEqual(await newSlot(page).getByRole("button", { name: /^(Cancel|Create)$/ }).evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label") ?? b.textContent)), ["Cancel", "Create"])
      await page.waitForTimeout(300)
      assert.equal(creates().length, 0, "the press of Add wrote nothing")
      const release = await heldWrite(page)
      await createSlot(page).click()
      await until(async () => (await createSlot(page).getAttribute("aria-busy")) === "true", "Create spins while the create is out")
      for (const name of ["Cancel", "Create"]) assert.equal(await newSlot(page).getByRole("button", { name, exact: true }).isDisabled(), true, `${name} takes no press`)
      assert.equal(await nameField(page).getAttribute("readonly"), "", "nor the name an edit")
      await page.keyboard.press("Escape")
      await nameField(page).press("Escape")
      await nameField(page).press("Enter")
      await exitField(page).click({ force: true })
      await page.waitForTimeout(200)
      assert.equal(await opened(page).count(), 0, "nor the Exit a pick")
      assert.equal(await newSlot(page).count(), 1, "and Escape leaves it")
      release()
      await tile(page, "Client 1").waitFor()
      await newSlot(page).waitFor({ state: "detached" })
      assert.equal(creates().length, 1, "one slot made")
      assert.deepEqual(JSON.parse(creates()[0].body), { name: "Client 1", exit: { kind: "source", source: "aurora" }, ingress: { kind: "vpnClient" } })
      await chooseConnection(page, /VPN Client/)
      assert.equal(await nameField(page).inputValue(), "Client 2", "the next press names the next slot")
    } finally {
      await close()
    }
  })

  test("19. Create, and Enter in the name, make the slot with the name typed, trimmed, and the Exit picked, and with a blank name neither sends", async () => {
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /VPN Client/)
      await nameField(page).fill("   ")
      await pressOver(createSlot(page), nameField(page))
      await nameField(page).press("Enter")
      await exitField(page).click()
      await opened(page).locator('[data-value="group:all-aurora"]').click()
      await opened(page).waitFor({ state: "detached" })
      assert.equal((await exitField(page).innerText()).trim(), "All Aurora")
      await nameField(page).fill("  Office ")
      await page.waitForTimeout(200)
      assert.equal(creates().length, 0, "nothing written yet, by the blank name's Enter neither")
      await nameField(page).press("Enter")
      await tile(page, "Office").waitFor()
      await newSlot(page).waitFor({ state: "detached" })
      assert.deepEqual(creates().map((r) => JSON.parse(r.body)), [{ name: "Office", exit: { kind: "group", group: "all-aurora" }, ingress: { kind: "vpnClient" } }])
    } finally {
      await close()
    }
  })

  test("19. a create the daemon refuses keeps the dialog as typed; a refused Exit's toast names the Exit, with Open to its page", async () => {
    const { page, close } = await open("")
    try {
      await page.route("**/api/slots/*", (r) => r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "groupEmpty", message: "This group has no servers." }) }))
      await chooseConnection(page, /VPN Client/)
      await nameField(page).fill("Office")
      await exitField(page).click()
      await opened(page).locator('[data-value="group:all-aurora"]').click()
      await createSlot(page).click()
      await toast(page, "All Aurora").waitFor()
      assert.equal(await toast(page, "All Aurora").getByRole("link", { name: "Open" }).or(toast(page, "All Aurora").getByRole("button", { name: "Open" })).count(), 1, "Open to the group's page")
      assert.equal(await nameField(page).inputValue(), "Office")
      assert.equal((await exitField(page).innerText()).trim(), "All Aurora")
      assert.equal(await createSlot(page).isEnabled(), true, "Create takes a press again")
    } finally {
      await close()
    }
  })

  test("19. a name another VPN Client has, whatever the case of its letters, is refused on the new slot's dialog as it is typed: ringed, Name in use under it, and Create sends nothing; one the daemon refuses keeps the dialog, the same way, until the next edit", async () => {
    daemon.set({ vpnClients: clients("Office") })
    const { page, close } = await open("")
    try {
      const error = newSlot(page).getByRole("alert")
      await chooseConnection(page, /VPN Client/)
      assert.equal(await nameField(page).inputValue(), "Client 1")
      for (const name of ["eu", " OFFICE "]) {
        await nameField(page).fill(name)
        assert.equal(await error.innerText(), "Name in use", name)
        assert.equal(await nameField(page).getAttribute("aria-invalid"), "true", `${name}: ringed`)
        assert.equal(await nameField(page).getAttribute("aria-describedby"), await error.getAttribute("id"))
        await pressOver(createSlot(page), nameField(page))
        await nameField(page).fill("Lab")
        assert.deepEqual([await error.count(), await nameField(page).getAttribute("aria-invalid"), await createSlot(page).isEnabled()], [0, null, true], "a free name ends it")
      }

      await page.route("**/api/slots/*", (r) => r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "nameTaken", message: "Name taken" }) }), { times: 1 })
      await nameField(page).fill("Default")
      await createSlot(page).click()
      await error.waitFor()
      assert.deepEqual([await error.innerText(), await nameField(page).inputValue(), await nameField(page).getAttribute("aria-invalid")], ["Name in use", "Default", "true"])
      await until(() => nameField(page).evaluate((el) => el === document.activeElement), "Create's keys go to the name the daemon refused")
      assert.equal(await page.locator("[data-sonner-toast]").count(), 0, "said once, in the dialog")
      await nameField(page).fill("Default 2")
      assert.deepEqual([await error.count(), await nameField(page).getAttribute("aria-invalid")], [0, null], "the next edit ends it")
      await createSlot(page).click()
      await tile(page, "Default 2").waitFor()
      await newSlot(page).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("19. after no answer the dialog stays as typed and says it, and its Retry that lands closes it; edited since, it stays, and Create makes a second slot", async () => {
    const { page, close } = await open("", { clock: true })
    try {
      let down = true
      await page.route("**/api/slots/*", (r) => (down ? r.abort() : r.continue()))
      const retry = newSlot(page).getByRole("button", { name: "Retry" })
      const noAnswer = async () => {
        await until(() => createSlot(page).getAttribute("aria-busy"), "the create out")
        await page.clock.fastForward(31_000)
        await newSlot(page).getByText("Request timed out", { exact: true }).waitFor()
        assert.equal(await toast(page, "timed out").count(), 0, "the dialog says it, and no toast does")
        assert.equal(await createSlot(page).isEnabled(), true, "Create takes a press again")
        down = false
      }
      await chooseConnection(page, /VPN Client/)
      await createSlot(page).click()
      await noAnswer()
      assert.equal(await nameField(page).inputValue(), "Client 1")
      await retry.click()
      await tile(page, "Client 1").waitFor()
      await newSlot(page).waitFor({ state: "detached" })

      down = true
      await chooseConnection(page, /VPN Client/)
      await createSlot(page).click()
      await noAnswer()
      await nameField(page).fill("Office")
      await retry.click()
      // The edited draft keeps the dialog open, so the board behind it is inert.
      await page.getByRole("group", { name: "Client 2", exact: true, includeHidden: true }).waitFor()
      assert.equal(await nameField(page).inputValue(), "Office", "the dialog holds what was typed since")
      await createSlot(page).click()
      await tile(page, "Office").waitFor()
      await newSlot(page).waitFor({ state: "detached" })
      assert.deepEqual([...daemon.slots()].length, 4, "EU, Slot 1, Slot 2 and Office")
    } finally {
      await close()
    }
  })

  test("19. Escape in the new slot's Exit menu closes the menu alone, and a press outside the dialog protects the draft", async () => {
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /VPN Client/)
      await nameField(page).fill("Office")
      await exitField(page).click()
      await opened(page).waitFor()
      await page.keyboard.press("Escape")
      await opened(page).waitFor({ state: "detached" })
      assert.equal(await nameField(page).inputValue(), "Office", "the dialog and its name stay")
      await page.mouse.click(8, 8)
      await asking(page).getByRole("button", { name: "Keep editing" }).click()
      await asking(page).waitFor({ state: "detached" })
      assert.equal(await nameField(page).inputValue(), "Office")
      await exitField(page).focus()
      await page.keyboard.press("Escape")
      await asking(page).getByRole("button", { name: "Discard", exact: true }).click()
      await newSlot(page).waitFor({ state: "detached" })
      assert.equal(creates().length, 0)
    } finally {
      await close()
    }
  })

  const pressCancel = (page) => newSlot(page).getByRole("button", { name: "Cancel", exact: true }).click()
  for (const [engine, way, act] of [
    ["chromium", "Cancel", pressCancel], ["webkit", "Cancel", pressCancel],
    ["chromium", "Escape", (page) => page.keyboard.press("Escape")],
  ]) {
    test(`19. in ${engine}, ${way} drops the new slot's dialog, writes nothing and gives the keys back to Add, which opens it fresh`, async () => {
      const { page, close } = await open("", { engine })
      try {
        await addConnection(page).focus()
        await page.keyboard.press("Space")
        await connectionKind(page, /VPN Client/).press("Enter")
        await nameField(page).fill("Office")
        await act(page)
        await asking(page).getByRole("button", { name: "Discard", exact: true }).click()
        await newSlot(page).waitFor({ state: "detached" })
        assert.equal(await onBox(page), true, `after ${way} the keys are on Add`)
        await page.waitForTimeout(300)
        assert.equal(creates().length, 0, `${way} made no slot`)
        await chooseConnection(page, /VPN Client/)
        assert.equal(await nameField(page).inputValue(), "Client 1")
      } finally {
        await close()
      }
    })
  }

  test("19. Enter held on Add, on its menu's item or pressed twice opens the dialog and makes nothing; held on Create, which Tab reaches, it makes one slot and opens no second dialog", async () => {
    const { page, close } = await open("")
    try {
      /* Playwright sends every down of a key already down as a repeat. */
      const held = async () => {
        for (const stop = Date.now() + 700; Date.now() < stop;) { await page.keyboard.down("Enter"); await page.waitForTimeout(30) }
        await page.keyboard.up("Enter")
        await page.waitForTimeout(300)
      }
      await addConnection(page).focus()
      await held()
      await connectionKind(page, /VPN Client/).press("Enter")
      await newSlot(page).waitFor()
      assert.equal(await newSlot(page).count(), 1)
      assert.equal(creates().length, 0, "a held Enter made no slot")
      await page.keyboard.press("Escape")
      await newSlot(page).waitFor({ state: "detached" })
      await page.keyboard.press("Enter")
      await connectionKind(page, /VPN Client/).focus()
      await held()
      assert.equal(await nameField(page).evaluate((el) => el === document.activeElement), true, "two presses, the second held, leave the keys in the name")
      assert.equal(creates().length, 0, "and made no slot")
      await page.keyboard.press("Tab")
      assert.ok(await exitField(page).evaluate((el) => el === document.activeElement), "Tab reaches Exit")
      for (const stop of [/^Details\./, /^Cancel$/, /^Create$/]) {
        await page.keyboard.press("Tab")
        const at = await page.evaluate(() => document.activeElement.getAttribute("aria-label") ?? document.activeElement.textContent)
        assert.match(at, stop)
      }
      await held()
      await tile(page, "Client 1").waitFor()
      assert.equal(creates().length, 1, "one slot")
      assert.equal(await newSlot(page).count(), 0, "and Add, which has the keys again, took none of the repeats")
      assert.equal(await onBox(page), true)
    } finally {
      await close()
    }
  })

  for (const engine of ENGINES) {
    test(`19. in ${engine}, once its slot lands the keys are on the board's Add`, async () => {
      const { page, close } = await open("", { engine })
      try {
        const release = await heldWrite(page)
        await chooseConnection(page, /VPN Client/)
        await createSlot(page).click()
        await until(() => createSlot(page).getAttribute("aria-busy"), "the create out")
        release()
        await tile(page, "Client 1").waitFor()
        await newSlot(page).waitFor({ state: "detached" })
        assert.equal(await onBox(page), true)
        assert.equal(creates().length, 1)
      } finally {
        await close()
      }
    })
  }

  test("19. a board left while a create is out and come back to is Add, spinning and taking no press until the slot lands", async () => {
    const { page, close } = await open("servers")
    try {
      await nav(page).getByRole("link", { name: "Dashboard" }).click()
      const release = await heldWrite(page)
      await chooseConnection(page, /VPN Client/)
      await createSlot(page).click()
      await until(() => createSlot(page).getAttribute("aria-busy"), "the create out")
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      await nav(page).getByRole("link", { name: "Dashboard" }).click()
      await until(async () => (await addConnection(page).getAttribute("aria-busy")) === "true", "the box spins while the create is out")
      await addConnection(page).click({ force: true })
      await page.waitForTimeout(200)
      assert.equal(await newSlot(page).count(), 0, "and takes no press")
      release()
      await tile(page, "Client 1").waitFor()
      await until(async () => (await addConnection(page).getAttribute("aria-busy")) === null, "the box done spinning")
      assert.equal(creates().length, 1)
    } finally {
      await close()
    }
  })

  test("19. the new slot's Cancel and Create are the editors' row: Create pressed keeps the keys and its width, its word kept under the spinner, Cancel waiting with none, and Still saving… after a second", async () => {
    const { page, close } = await open("")
    try {
      /* Every attempt held, its resends too, so the create stays out past a second. */
      const held = holdWrites(page, "**/api/slots/*")
      await held.install()
      await chooseConnection(page, /VPN Client/)
      const create = createSlot(page)
      const cancel = newSlot(page).getByRole("button", { name: "Cancel", exact: true })
      const shape = (b) => b.evaluate((el) => ({ width: el.getBoundingClientRect().width, text: el.textContent, svgs: el.querySelectorAll("svg").length, busy: el.getAttribute("aria-busy"), disabled: el.disabled, opacity: getComputedStyle(el).opacity }))
      await newSlot(page).evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
      const idle = await shape(create)
      await create.focus()
      await page.keyboard.press("Enter")
      await until(async () => (await shape(create)).opacity === "0.5", "the create out, its button faded")
      const out = await shape(create)
      assert.deepEqual(out, { width: idle.width, text: "Create", svgs: 1, busy: "true", disabled: false, opacity: "0.5" }, "the spinner over its kept word, as wide, at half strength")
      assert.equal(await create.getAttribute("aria-disabled"), "true", "taking no press")
      assert.equal(await create.evaluate((el) => el === document.activeElement), true, "and keeping the keys")
      assert.deepEqual([await cancel.getAttribute("aria-busy"), await cancel.locator("svg").count(), await cancel.isDisabled()], [null, 0, true], "Cancel waits, no spinner of its own")
      await page.keyboard.press("Enter")
      await newSlot(page).getByText("Still saving…", { exact: true }).waitFor()
      const [row, dialog] = [await create.evaluate((el) => el.parentElement.getBoundingClientRect().toJSON()), await newSlot(page).boundingBox()]
      assert.ok(row.right <= dialog.x + dialog.width && row.left >= dialog.x, `Still saving…, Cancel and Create fit the dialog: ${JSON.stringify([row, dialog])}`)
      await held.release()
      await tile(page, "Client 1").waitFor()
      assert.equal(new Set(creates().map((r) => r.path)).size, 1, "one slot, its resends the same create, the second Enter sending none")
      assert.equal(await onBox(page), true, "the keys on Add once it lands")
    } finally {
      await close()
    }
  })

  /** Two slots on Direct on a short phone screen. */
  const twoOnDirect = () => daemon.set({ slots: new Map(["EU", "Home"].map((name, i) => [name.toLowerCase(), slotView(name.toLowerCase(), 3 + i, { name, exit: { kind: "direct" } })])) })
  const middleOf = async (locator) => { const b = await locator.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }

  test("19. on a 390 by 664 phone a tap on the VPN Client choice and two more on the same place make no VPN Client", async () => {
    twoOnDirect()
    const { page, close } = await open("", { width: 390, height: 664, touch: true })
    try {
      await addConnection(page).tap()
      const at = await middleOf(connectionKind(page, /VPN Client/))
      await page.touchscreen.tap(at.x, at.y)
      await newSlot(page).waitFor()
      await page.touchscreen.tap(at.x, at.y)
      await page.waitForTimeout(150)
      await page.touchscreen.tap(at.x, at.y)
      await page.waitForTimeout(400)
      assert.equal(creates().length, 0, "the taps after the first made no VPN Client")
    } finally {
      await close()
    }
  })

  test("19. the phone's keyboard coming up over the new slot's dialog, going, and the phone turned leave the dialog as typed", async () => {
    twoOnDirect()
    const { page, close } = await open("", { width: 390, height: 740, touch: true })
    try {
      await addConnection(page).tap()
      await connectionKind(page, /VPN Client/).tap()
      await nameField(page).fill("Office")
      for (const size of [{ width: 390, height: 480 }, { width: 390, height: 740 }, { width: 740, height: 390 }]) {
        await page.setViewportSize(size)
        await page.waitForTimeout(150)
        assert.equal(await nameField(page).inputValue(), "Office", JSON.stringify(size))
      }
      assert.equal(creates().length, 0, "nothing written")
    } finally {
      await close()
    }
  })

  const trash = (page, name) => tile(page, name).getByRole("button", { name: `Delete ${name}`, exact: true })
  const deletes = () => requests("DELETE", "api/slots/eu")

  test("19. a slot's trash asks before it deletes, the keys on Cancel, which writes nothing; Delete spins and nothing closes the dialog until the slot is gone", async () => {
    const { page, close } = await open("")
    try {
      const button = trash(page, "EU")
      await button.waitFor()
      assert.equal(await tile(page, "EU").getByRole("link").count(), 0, "our own tile holds no way out to UniFi: every one led to the same settings page")
      await button.click()
      await asking(page).waitFor()
      assert.equal((await asking(page).getByRole("heading").innerText()).trim(), "Delete EU?")
      await asking(page).getByText("Removes the VPN Client from UniFi. Move any Policy Table routes off it first.", { exact: true }).waitFor()
      const cancel = asking(page).getByRole("button", { name: "Cancel" })
      const remove = asking(page).getByRole("button", { name: "Delete", exact: true })
      assert.equal(await cancel.evaluate((el) => el === document.activeElement), true, "the keys on Cancel")
      await cancel.click()
      await asking(page).waitFor({ state: "detached" })
      assert.equal(await button.evaluate((el) => el === document.activeElement), true, "Cancel gives the keys back")
      assert.equal(deletes().length, 0, "and writes nothing")
      const release = await heldWrite(page)
      await button.click()
      await remove.click()
      await until(() => remove.getAttribute("aria-busy"), "Delete spins")
      assert.equal(await remove.isDisabled(), true)
      assert.equal(await cancel.isDisabled(), true)
      await page.keyboard.press("Escape")
      await page.waitForTimeout(200)
      assert.equal(await asking(page).count(), 1, "nothing closes it while the delete is out")
      release()
      await tile(page, "EU").waitFor({ state: "detached" })
      await asking(page).waitFor({ state: "detached" })
      assert.equal(deletes().length, 1)
      assert.equal(daemon.slot("eu"), undefined)
    } finally {
      await close()
    }
  })

  test("19. a new disabled route refuses Delete in place, and a fresh check unlocks it without deleting", async () => {
    const { page, close } = await open("")
    try {
      await trash(page, "EU").click()
      const dialog = asking(page)
      const remove = dialog.getByRole("button", { name: "Delete", exact: true })
      await until(async () => await remove.isEnabled() && requests("POST", "api/unifi/refresh").length === 1, "opened with a live check")
      withUnifi("eu", { routes: [{ name: "Guest network", kind: "static route", enabled: false, killSwitch: null }] })
      await remove.click()
      await dialog.getByText("Guest network").waitFor()
      await dialog.getByText("Disabled", { exact: true }).waitFor()
      assert.equal(await remove.isDisabled(), true)
      assert.ok(await remove.evaluate((el) => el === document.activeElement))
      assert.equal(await toast(page, "still routed").count(), 0)
      assert.equal(await dialog.getByRole("link", { name: /Open UniFi/ }).getAttribute("target"), "_blank")
      withUnifi("eu", { routes: [] })
      await dialog.getByRole("button", { name: "Check again" }).click()
      await dialog.getByText("No Policy Table routes left in UniFi").waitFor()
      assert.equal(await remove.isEnabled(), true)
      assert.equal(deletes().length, 1)
      await remove.click()
      await dialog.waitFor({ state: "detached" })
      assert.equal(deletes().length, 2)
    } finally {
      await close()
    }
  })

  test("a Delete that UniFi's routes block stays as it is under the pointer", async () => {
    withUnifi("eu", { routes: [{ name: "TV via EU", kind: "traffic route", enabled: true, killSwitch: true }] })
    const { page, close } = await open("")
    try {
      await trash(page, "EU").click()
      const remove = asking(page).getByRole("button", { name: "Delete", exact: true })
      await asking(page).getByText("TV via EU").waitFor()
      await until(async () => (await remove.getAttribute("aria-busy")) === null, "the check on opening answered")
      assert.equal(await remove.getAttribute("aria-disabled"), "true")
      const { rest, hovered } = await underPointer(page, remove)
      assert.equal(hovered, rest)
    } finally {
      await close()
    }
  })

  test("returning to a blocked dialog checks once after five seconds and never deletes", async () => {
    withUnifi("eu", { routes: [{ name: "TV via EU", kind: "traffic route", enabled: true, killSwitch: true }] })
    const { page, close } = await open("", { clock: true })
    try {
      const checks = () => requests("POST", "api/unifi/refresh").length
      const back = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
      await trash(page, "EU").click()
      const dialog = asking(page)
      const check = dialog.getByRole("button", { name: "Check again" })
      await until(async () => checks() === 1 && await check.isEnabled(), "initial inventory")
      await back()
      await page.clock.fastForward(5100)
      assert.equal(checks(), 1)
      withUnifi("eu", { routes: [] })
      await back()
      await back()
      await dialog.getByText("No Policy Table routes left in UniFi").waitFor()
      assert.equal(checks(), 2)
      assert.equal(deletes().length, 0)
      await dialog.getByRole("button", { name: "Cancel" }).click()
      await dialog.waitFor({ state: "detached" })
      await page.clock.fastForward(5100)
      await back()
      assert.equal(checks(), 2)
    } finally { await close() }
  })

  test("19. a slot's trash takes no press while its Exit pick or its VPN Client's Enable is out", async () => {
    let { page, close } = await open("")
    try {
      await trash(page, "EU").waitFor()
      const release = await heldWrite(page)
      await pickExit(page, "direct")
      await until(() => trash(page, "EU").isDisabled(), "held by the pick")
      release()
      await until(() => trash(page, "EU").isEnabled(), "and back once it is answered")
    } finally {
      await close()
    }
    daemon.reset()
    withUnifi("eu", { client: "disabled" });
    ({ page, close } = await open(""))
    try {
      let release
      const released = new Promise((r) => { release = r })
      await page.route("**/api/slots/eu/**", async (route) => { await released; await route.continue().catch(() => {}) }, { times: 1 })
      const enable = tile(page, "EU").getByRole("button", { name: "Enable", exact: true })
      await enable.focus()
      await page.keyboard.press("Enter")
      await until(() => trash(page, "EU").isDisabled(), "held by Enable")
      assert.equal(await enable.getAttribute("aria-disabled"), "true", "Enable uses aria-disabled while in flight")
      assert.equal(await enable.evaluate((el) => el.disabled), false, "Enable stays focusable while in flight")
      assert.equal(await enable.evaluate((el) => el === document.activeElement), true, "focus stays on Enable in flight")
      release()
      await until(() => trash(page, "EU").isEnabled(), "and back once it is answered")
      await until(() => page.getByRole("combobox", { name: "Exit of EU" }).evaluate((el) => el === document.activeElement), "focus moves to EU's Exit combobox once Enable dismisses")
    } finally {
      await close()
    }
  })

  /** EU on All Aurora over TV on Amsterdam, in the one column of a narrow page. */
  const seedStacked = () => daemon.set({ slots: new Map([
    ["eu", daemon.slot("eu")],
    ["tv", slotView("tv", 1, { name: "TV", exit: { kind: "server", server: "l-ams" } })],
  ]) })
  const activeServer = (page, name) => tile(page, name).locator("[data-slot=active-server]")

  test("a tile's server card opens under the words in its row: a pool's server on the left, a single server's ping on the right", async () => {
    seedStacked()
    const { page, close } = await open("", { width: 1280 })
    try {
      assertUnder(await hoverCard(page, activeServer(page, "EU")), "start", "EU")
      assertUnder(await hoverCard(page, activeServer(page, "TV")), "end", "TV")
    } finally { await close() }
  })

  test("a card the mouse opened lets a click through to the control under it, while one a click opened stays under a press, so its words can be selected", async () => {
    seedStacked()
    const { page, close } = await open("", { width: 480 })
    try {
      const { card, box } = await hoverCard(page, activeServer(page, "EU"))
      const rename = tile(page, "TV").getByRole("button", { name: "Rename TV" })
      const at = await rename.boundingBox()
      const point = { x: at.x + at.width / 2, y: at.y + at.height / 2 }
      assert.ok(point.x > box.x && point.x < box.x + box.width && point.y > box.y && point.y < box.y + box.height, `the card covers Rename: ${JSON.stringify({ at, box })}`)
      await page.mouse.click(point.x, point.y)
      await tile(page, "TV").getByRole("textbox").waitFor()
      await page.keyboard.press("Escape")
      await page.mouse.move(0, 0)
      await card.waitFor({ state: "detached" })
      await page.waitForTimeout(400)
      await activeServer(page, "EU").click()
      await card.waitFor()
      const words = card.getByText("Stability", { exact: true })
      await words.hover()
      await page.waitForTimeout(400)
      await words.click()
      assert.equal(await card.count(), 1, "the card stays under the mouse and a press on it")
      await words.dblclick()
      assert.match(await page.evaluate(() => getSelection().toString()), /Stability/, "its words can be selected")
      await page.keyboard.press("Escape")
      await card.waitFor({ state: "detached" })
      assert.equal(await activeServer(page, "EU").evaluate((el) => el === document.activeElement), true, "Esc gives the keys back to the fact")
      await activeServer(page, "EU").click()
      await words.click()
      await page.mouse.click(470, 800)
      await card.waitFor({ state: "detached" })
    } finally { await close() }
  })

  test("no card on the page opens under an open Exit menu, dropdown or select, and it opens again once that closes", async () => {
    seedStacked()
    const { page, close } = await open("", { width: 1280 })
    try {
      const card = page.locator("[role=tooltip]")
      const none = async (what) => { await page.waitForTimeout(500); assert.equal(await card.count(), 0, what) }
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = await opened(page).boundingBox()
      const ping = await activeServer(page, "TV").boundingBox()
      const point = [ping.x + ping.width - 10, ping.y + ping.height / 2]
      assert.ok(point[0] > menu.x + menu.width, "TV's ping stands clear of the menu")
      await page.mouse.move(...point, { steps: 4 })
      await none("under the Exit menu")
      await page.keyboard.press("Escape")
      await opened(page).waitFor({ state: "detached" })
      await hoverCard(page, activeServer(page, "TV"))
      await page.mouse.move(0, 0)
      await card.waitFor({ state: "detached" })

      /* A dropdown and a select shield the page from a real mouse, so the event is the fact's own. */
      const pointAt = async (fact) => { await fact.dispatchEvent("pointerout", { pointerType: "mouse" }); await fact.dispatchEvent("pointermove", { pointerType: "mouse" }) }
      const fact = await activeServer(page, "TV").elementHandle()
      await addConnection(page).click()
      await page.locator("[data-slot=dropdown-menu-content]").waitFor()
      await pointAt(fact)
      await none("under the dropdown")
      await page.keyboard.press("Escape")
      await page.locator("[data-slot=dropdown-menu-content]").waitFor({ state: "detached" })
      await pointAt(fact)
      await card.waitFor()

      await page.goto(`${daemon.url}sources/aurora`)
      const week = await weekButton(page).elementHandle()
      await page.getByRole("button", { name: "Settings for Aurora" }).click()
      const settings = page.getByRole("dialog", { name: "Settings" })
      await settings.getByRole("button", { name: "Advanced" }).click()
      await settings.getByRole("combobox", { name: "User-Agent" }).click()
      await page.locator("[data-slot=select-content]").waitFor()
      await pointAt(week)
      await none("under the select")
      await page.keyboard.press("Escape")
      await page.locator("[data-slot=select-content]").waitFor({ state: "detached" })
      await pointAt(week)
      await card.waitFor()
    } finally { await close() }
  })

  test("a new connection's Details open under the dialog's footer, clear of its fields", async () => {
    const { page, close } = await open("", { width: 1280 })
    try {
      await chooseConnection(page, /VPN Client/)
      const shown = await hoverCard(page, newSlot(page).getByRole("button", { name: /^Details/ }))
      assertUnder(shown, "start", "Details")
      const create = await createSlot(page).boundingBox()
      assert.ok(shown.box.y >= create.y + create.height, "under Create")
    } finally { await close() }
  })

  test("an offline pool and the timer actions stay inside the viewport", async () => {
    const revert = { exit: { kind: "direct" }, at: new Date(Date.now() + 3600e3).toISOString() }
    daemon.changeSlot("eu", { revert, status: "failed", downReason: "confirmedDead", appliedServer: null, server: null })
    const { page, close } = await open("", { width: 360 })
    try {
      const eu = tile(page, "EU")
      for (const width of [360, 640, 1280]) {
        await page.setViewportSize({ width, height: 760 })
        for (const slot of ["active-server", "timer-segment"]) {
          const trigger = eu.locator(`[data-slot=${slot}]`)
          await trigger.click()
          const surface = page.locator(slot === "active-server" ? "[role=tooltip]" : "[role=dialog]").filter({ hasText: "All Aurora" })
          await surface.waitFor()
          const box = await surface.boundingBox()
          assert.ok(box.x >= 16 && box.x + box.width <= width - 16, `${width}px ${slot} at ${box.x} + ${box.width}`)
          assert.ok(await surface.evaluate((el) => el.scrollWidth <= el.clientWidth))
          await page.keyboard.press("Escape")
          await surface.waitFor({ state: "detached" })
        }
      }
    } finally { await close() }
  })

  test("17. a slot on a server Exit names the server in its menu alone: its line is the ping at the right inside ServerFact (no stability bars), when it leaves by while it does, and Last active beside it when no pass vouches for the server", async () => {
    const eu = slotView("eu", 3, { name: "EU", exit: { kind: "server", server: "l-ams" } })
    const shows = async (slot) => {
      daemon.set({ slots: new Map([["eu", slot]]) })
      const { page, close } = await open("")
      const line = tile(page, "EU").locator("[data-slot=slot-line]")
      await line.getByText(/ms$|^Switching by/).waitFor()
      return { page, close, line }
    }
    let { page, close, line } = await shows(eu)
    try {
      assert.equal((await line.innerText()).trim(), "15 / 21 ms", "the ping alone, without stability bars")
      assert.equal(await line.locator("[data-slot=bars]").count(), 0, "no stability bars on Dashboard tiles")
      assert.equal(await line.locator("img, svg").count(), 0, "no second flag")
      assert.match(await page.getByRole("combobox", { name: "Exit of EU" }).innerText(), /Amsterdam/)
      const [ping, row] = [await line.getByText("15 / 21 ms").boundingBox(), await line.boundingBox()]
      assert.ok(row.x + row.width - (ping.x + ping.width) < 2, "the ping against the line's right edge")
      await line.locator("[data-slot=active-server]").hover()
      const card = page.locator("[data-radix-popper-content-wrapper]")
      await card.waitFor()
      const words = (await card.innerText()).replace(/\s+/g, " ")
      assert.match(words, /Server Amsterdam/, "opens the shared ServerFact card")
      assert.match(words, /Ping 15 \/ 21 ms/, "entity hovercard shows complete summary including ping")
      assert.equal(await card.locator("[data-side]").first().getAttribute("data-side"), "bottom", "ServerFact opens below its trigger")
      assert.match(words, /Stability High/, "shows compact stability summary instead of raw daemon math")
    } finally {
      await close()
    }
    ({ page, close, line } = await shows({ ...eu, leavingBy: new Date(Date.now() + 600e3).toISOString() }))
    try {
      assert.match((await line.innerText()).trim(), /^Switching by \S+/)
      await line.locator("[data-slot=active-server]").hover()
      const card = page.locator("[data-radix-popper-content-wrapper]")
      await card.waitFor()
      assert.match((await card.innerText()).replace(/\s+/g, " "), /Ping 15 \/ 21 ms/, "includes ping when Switching by hides it")
    } finally {
      await close()
    }
    ({ page, close, line } = await shows({ ...eu, appliedServer: null, runtime: { ...eu.runtime, phase: "unknown" } }))
    try {
      assert.equal((await line.innerText()).replace(/\s+/g, " ").trim(), "Last active 15 / 21 ms")
      await line.getByRole("button", { name: /^Last active server: Amsterdam/ }).hover()
      const card = page.locator("[data-radix-popper-content-wrapper]")
      await card.waitFor()
      const words = (await card.innerText()).replace(/\s+/g, " ")
      assert.match(words, /Last active server Amsterdam/)
      assert.match(words, /Ping 15 \/ 21 ms/, "entity hovercard shows complete summary beside Last active")
    } finally {
      await close()
    }
  })

  test("17. a group the daemon refuses to make is the draft's toast, in its reason's words: the draft stays, its ticks with it, and no group is made", async () => {
    const { page, close } = await open("servers")
    try {
      await nav(page).getByRole("link", { name: /All Aurora/ }).waitFor()
      await page.route(/\/api\/groups\/(?!preview$)[^/]+$/, (route) => route.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "sourcesGone", message: "Every source this group named is gone. Choose a source." }) }))
      await draftGroup(page)
      await boxOf(page, "Paris").click()
      await saveBar(page).getByRole("button", { name: "Create", exact: true }).click()
      await toast(page, "sources removed").waitFor()
      assert.equal(new URL(page.url()).pathname, BASE + "groups/new", "the draft stays")
      assert.ok(await tickedOf(page, "Paris"), "its tick with it")
      assert.equal(await nav(page).getByRole("link", { name: /New group/ }).count(), 0)
      assert.equal(daemon.groups().length, 1)
    } finally {
      await close()
    }
  })

  test("17. a board assignment beaten by another writer overwrites nothing, says what is stored over the reader's pick, and Keep mine puts the pick back over it, keeping the other writer's name", async () => {
    const { page, close } = await open("")
    try {
      const menu = page.getByRole("combobox", { name: "Exit of EU" })
      await menu.waitFor()
      await page.route("**/api/state", (r) => r.abort(), { times: 1 })
      await page.route("**/api/events", (r) => r.abort())
      daemon.renameSlot("eu", "Theirs")
      await menu.click()
      await page.getByRole("dialog").getByText("Frankfurt").click()
      const said = toast(page, "changed to")
      await said.waitFor()
      assert.equal(requests("PUT", "api/slots/eu")[0].status, 412)
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "EU changed to All Aurora Your value: Frankfurt Keep mine", "what is stored now, then the reader's pick")
      assert.equal(daemon.slot("eu").name, "Theirs", "nothing overwritten")
      await until(async () => (await shownWords(page.getByRole("combobox", { name: "Exit of Theirs" }))) === "All Aurora", "the select shows what is stored")
      await said.getByRole("button", { name: "Keep mine" }).click()
      await until(() => daemon.slot("eu").exit.server === "l-fra", "Keep mine stores the pick")
      const [first, again] = requests("PUT", "api/slots/eu")
      assert.notEqual(again.idempotencyKey, first.idempotencyKey, "a new write under a new key")
      assert.deepEqual(JSON.parse(again.body), { kind: "setExit", exit: { kind: "server", server: "l-fra" }, duration: "always" }, "the pick alone, so the other writer's name stays")
      assert.equal(daemon.slot("eu").name, "Theirs")
      await said.waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. a phone shows every tile without sideways scrolling", async () => {
    daemon.set({ vpnClients: clients("Office WireGuard") })
    const { page, close } = await open("", { width: 390 })
    try {
      await board(page).getByText("Office WireGuard").waitFor()
      assert.equal(await boxes(page).count(), 2)
      await addConnection(page).waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    } finally {
      await close()
    }
  })

  test("17. Tab goes from a tile's name field to its ✓ and × with the field open, and on past them keeps the draft open unsent, the keys on the next control, as a press outside does; ✓ saves", async () => {
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      const name = box.getByLabel("Name of EU")
      const focused = () => page.evaluate(() => { const el = document.activeElement; return `${el?.tagName} ${el?.getAttribute("aria-label") ?? ""}`.trim() })
      await box.getByRole("button", { name: "Rename EU" }).click()
      await name.fill("Europe")
      await page.keyboard.press("Tab")
      assert.equal(await focused(), "BUTTON Save name", "Tab reaches ✓")
      assert.equal(await name.inputValue(), "Europe", "the field stays open")
      await page.keyboard.press("Tab")
      assert.equal(await focused(), "BUTTON Cancel", "Tab reaches ×")
      assert.equal(await name.inputValue(), "Europe", "the field still open")
      assert.equal(requests("PUT", "api/slots/eu").length, 0, "nothing saved yet")
      await page.keyboard.press("Tab")
      assert.doesNotMatch(await focused(), /^BODY|Save name|Cancel|^INPUT/, "the keys go on, never to the page's body")
      assert.equal(await name.inputValue(), "Europe", "Tab past × keeps the draft open")
      await name.fill("Europa")
      await page.mouse.click(700, 800)
      assert.equal(await name.inputValue(), "Europa", "a press outside keeps it open too")
      assert.equal(requests("PUT", "api/slots/eu").length, 0, "nothing sent by leaving the field")
      await box.getByRole("button", { name: "Save name" }).click()
      await tile(page, "Europa").waitFor()
      assert.deepEqual(JSON.parse(requests("PUT", "api/slots/eu")[0].body), { kind: "rename", name: "Europa" }, "✓ saves")
    } finally {
      await close()
    }
  })

  test("17. an Enter held through a tile's rename saves once and leaves the field closed, the keys on Rename", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByRole("button", { name: "Rename EU" }).click()
      await tile(page, "EU").getByLabel("Name of EU").fill("Europe")
      await page.keyboard.down("Enter")
      for (const stop = Date.now() + 600; Date.now() < stop;) { await page.keyboard.down("Enter"); await page.waitForTimeout(30) }
      await page.keyboard.up("Enter")
      const box = tile(page, "Europe")
      await box.waitFor()
      assert.equal(await box.getByRole("textbox").count(), 0, "the held Enter opens no field again")
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Rename Europe", "the keys on Rename")
      assert.equal(requests("PUT", "api/slots/eu").length, 1, "one rename")
    } finally {
      await close()
    }
  })

  test("17. renaming a slot on its tile leaves its Exit untouched", async () => {
    const { page, close } = await open("")
    try {
      await page.getByRole("button", { name: "Rename EU" }).click()
      const name = page.getByLabel("Name of EU")
      await name.fill("Europe")
      await name.press("Enter")
      const put = await until(() => requests("PUT", "api/slots/eu")[0], "the rename")
      assert.equal(put.ifMatch, '"3"')
      assert.deepEqual(JSON.parse(put.body), { kind: "rename", name: "Europe" })
      await tile(page, "Europe").waitFor()
    } finally {
      await close()
    }
  })

  test("17. a connection's name field stops at the 48 characters the daemon takes, and a longer one stored before is refused once it is edited", async () => {
    daemon.set({ slots: new Map([["eu", { ...daemon.slot("eu"), name: "x".repeat(60) }]]) })
    const { page, close } = await open("")
    try {
      const box = page.locator("[data-tile=eu]")
      const name = box.getByRole("textbox")
      await box.getByRole("button", { name: /^Rename x/ }).click()
      assert.equal(await box.getByRole("alert").count(), 0, "the stored name is left as it is")
      await name.press("ArrowRight")
      await name.press("Backspace")
      await box.getByRole("alert").getByText("At most 48 characters", { exact: true }).waitFor()
      await name.press("Enter")
      assert.equal(await name.inputValue(), "x".repeat(59), "Enter keeps the field open")
      await name.fill("")
      await name.pressSequentially("y".repeat(60))
      assert.equal(await name.inputValue(), "y".repeat(48))
      await name.press("Enter")
      await tile(page, "y".repeat(48)).waitFor()
      assert.deepEqual(requests("PUT", "api/slots/eu").map((r) => JSON.parse(r.body)), [{ kind: "rename", name: "y".repeat(48) }])
    } finally {
      await close()
    }
  })

  test("17. a name another VPN Client has, whatever the case of its letters, is refused in the tile's name field: ringed, In use inside it, Enter and leaving keep it open, and × or Esc puts the old name back", async () => {
    daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["home", slotView("home", 1, { name: "Home", exit: { kind: "block" } })]]), vpnClients: clients("Office") })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      const name = box.getByLabel("Name of EU")
      const error = box.getByRole("alert")
      const cancel = box.getByRole("button", { name: "Cancel", exact: true })
      const pencil = box.getByRole("button", { name: "Rename EU" })
      for (const [typed, out] of [["home", () => name.press("Escape")], [" OFFICE ", () => cancel.click()]]) {
        await pencil.click()
        assert.equal(await cancel.count(), 1, "the × stands beside every name being typed, for a hand with no Esc")
        const header = box.locator("[data-slot=tile-header]")
        const before = await header.boundingBox()
        await name.fill(typed)
        assert.equal(await error.locator("[aria-hidden]").innerText(), "In use", typed)
        assert.equal(await error.locator(".sr-only").innerText(), "Name in use")
        assert.equal(await box.getByRole("button", { name: "Save name" }).isDisabled(), true)
        assert.deepEqual(await header.boundingBox(), before, "a duplicate keeps the header still")
        assert.equal(await name.getAttribute("aria-invalid"), "true", `${typed}: ringed`)
        assert.equal(await name.getAttribute("aria-describedby"), await error.getAttribute("id"))
        await name.press("Enter")
        await page.mouse.click(700, 800)
        assert.equal(await name.inputValue(), typed, "Enter and leaving keep it open")
        await name.focus()
        await out()
        await pencil.waitFor()
        assert.equal(await error.count(), 0)
      }
      assert.equal(requests("PUT", "api/slots/eu").length, 0, "nothing sent")
      await pencil.click()
      await name.fill("eu")
      assert.equal(await error.count(), 0, "a slot's own name isn't taken from it")
      await name.press("Enter")
      await tile(page, "eu").waitFor()
    } finally {
      await close()
    }
  })

  test("17. Enter over an emptied name closes with the old one; Esc, Enter and the field's ✓ and × each give the focus back to Rename", async () => {
    for (const width of [1280, 360]) {
      daemon.reset()
      const { page, close } = await open("", { width, touch: width < 640 })
      try {
        const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label"))
        const named = (name) => tile(page, name)
        const field = (name) => named(name).getByRole("textbox", { name: `Name of ${name}` })
        await named("EU").getByRole("button", { name: "Rename EU" }).click()
        await field("EU").fill("  ")
        assert.equal(await named("EU").getByRole("alert").count(), 0, `${width} px`)
        await field("EU").press("Enter")
        await until(async () => (await focused()) === "Rename EU", `${width} px: the old name, with the focus back`)
        assert.equal(await field("EU").count(), 0)
        await page.keyboard.press("Enter")
        const sizes = await named("EU").evaluate((t) => ["Save name", "Cancel"].map((n) => t.querySelector(`button[aria-label="${n}"]`).getBoundingClientRect().height))
        const want = width < 640 ? 28 : 24
        assert.deepEqual(sizes, [want, want], `${width} px: its ✓ and ×`)
        await field("EU").press("Escape")
        await until(async () => (await focused()) === "Rename EU", `${width} px: Esc gives the focus back`)
        await page.keyboard.press("Enter")
        await field("EU").fill("Europe")
        await field("EU").press("Enter")
        await named("Europe").waitFor()
        await until(async () => (await focused()) === "Rename Europe", `${width} px: Enter gives the focus back`)
        await page.keyboard.press("Enter")
        await field("Europe").fill("EU")
        await named("Europe").getByRole("button", { name: "Save name" }).click()
        await named("EU").waitFor()
        await until(async () => (await focused()) === "Rename EU", `${width} px: the ✓ saves and gives the focus back`)
        await page.keyboard.press("Enter")
        await named("EU").getByRole("button", { name: "Cancel", exact: true }).click()
        await until(async () => (await focused()) === "Rename EU", `${width} px: the × gives the focus back`)
        assert.equal(requests("PUT", "api/slots/eu").length, 2, "Europe, then EU")
      } finally {
        await close()
      }
    }
  })

  test("17. a rename the daemon refuses as taken opens the name field again on what was sent, with In use inside it and no toast, until the next edit, which saves; Esc puts the old name back; and what is typed elsewhere keeps the keys", async () => {
    daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["home", slotView("home", 1, { name: "Home", exit: { kind: "block" } })]]) })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      const name = box.getByLabel("Name of EU")
      const error = box.getByRole("alert")
      const refuse = async () => {
        let release
        const held = new Promise((done) => { release = done })
        await page.route("**/api/slots/eu", async (r) => { await held; await r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "nameTaken", message: "Name taken" }) }) }, { times: 1 })
        return release
      }
      const rename = async (to) => {
        await box.getByRole("button", { name: "Rename EU" }).click()
        await name.fill(to)
        await name.press("Enter")
        await box.getByRole("button", { name: `Rename ${to}`, disabled: true }).waitFor()
      }
      const refused = async () => {
        await error.waitFor()
        assert.deepEqual([await error.locator("[aria-hidden]").innerText(), await name.inputValue(), await name.getAttribute("aria-invalid")], ["In use", "Default", "true"])
        assert.equal(await box.getByRole("button", { name: "Cancel", exact: true }).count(), 1, "the × beside it")
        assert.equal(await page.locator("[data-sonner-toast]").count(), 0, "said once, in the field")
      }
      let release = await refuse()
      await rename("Default")
      release()
      await refused()
      assert.equal(await name.evaluate((el) => el === document.activeElement), true, "the keys are in it")
      await name.press("Enter")
      await refused()
      await name.press("Escape")
      await box.getByText("EU", { exact: true }).waitFor()
      assert.equal(await error.count(), 0)

      release = await refuse()
      await rename("Default")
      const other = tile(page, "Home")
      await other.getByRole("button", { name: "Rename Home" }).click()
      await other.getByLabel("Name of Home").pressSequentially("Ho")
      release()
      await refused()
      await page.keyboard.type("use")
      assert.equal(await other.getByLabel("Name of Home").inputValue(), "House", "a refusal takes no keys from a field in use")
      await page.keyboard.press("Escape")

      await name.fill("Default 2")
      assert.deepEqual([await error.count(), await name.getAttribute("aria-invalid")], [0, null], "the next edit ends it")
      await name.press("Enter")
      await tile(page, "Default 2").waitFor()
      assert.equal(daemon.slot("eu").name, "Default 2")
    } finally {
      await close()
    }
  })

  test("17. a rename refused as taken after the reader left the Dashboard is its toast, and coming back opens no field", async () => {
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/eu", async (r) => { await held; await r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "nameTaken", message: "Name taken" }) }) }, { times: 1 })
      await box.getByRole("button", { name: "Rename EU" }).click()
      await box.getByLabel("Name of EU").fill("Default")
      await box.getByLabel("Name of EU").press("Enter")
      await box.getByRole("button", { name: "Rename Default", disabled: true }).waitFor()
      await nav(page).getByRole("link", { name: "Events" }).click()
      await page.waitForURL(/\/events$/)
      release()
      await toast(page, "EU name in use").waitFor()
      await nav(page).getByRole("link", { name: "Dashboard" }).click()
      await box.getByRole("button", { name: "Rename EU" }).waitFor()
      assert.equal(await box.getByLabel("Name of EU").count(), 0)
    } finally {
      await close()
    }
  })

  test("17. a slot whose tunnel has no handshake yet is Connecting… for 15 s from when it starts serving, then Not connected, and one found so is Not connected at once", async () => {
    const old = new Date(Date.now() - 3_600_000).toISOString()
    const serving = { status: "serving", server: "l-ams", appliedServer: "l-ams", pending: false }
    const unestablished = () => ({ ...daemon.slot("eu").runtime, networkEstablished: false })
    daemon.set({ slots: new Map([["eu", { ...daemon.slot("eu"), createdAt: old, runtime: unestablished() }]]) })
    const { page, close } = await open("", { clock: true })
    try {
      const box = tile(page, "EU")
      const amber = box.locator("[data-slot=slot-line]").getByText("Not connected", { exact: true })
      const spins = () => box.locator("[data-slot=slot-line] [data-slot=spinner]").count()
      await amber.waitFor()
      assert.equal(await toneOf(amber), "warn")
      assert.equal(await spins(), 0, "a tunnel found broken waits for nothing")

      for (const from of [{ status: "block", server: null, appliedServer: null, exit: { kind: "block" } }, { status: "checking", server: null, appliedServer: null }]) {
        daemon.changeSlot("eu", from)
        await amber.waitFor({ state: "detached" })
        daemon.changeSlot("eu", { ...serving, exit: { kind: "group", group: "all-aurora" }, runtime: unestablished() })
        await lineIs(box, "Amsterdam (Connecting…)")
        assert.equal(await spins(), 1, `${from.status}: waiting`)
        await page.clock.fastForward(14_000)
        assert.equal(await lineOf(box), "Amsterdam (Connecting…)", `${from.status}: for the whole grace`)
        await page.clock.fastForward(1_500)
        await amber.waitFor()
        assert.equal(await spins(), 0)
      }

      daemon.changeSlot("eu", { runtime: { ...unestablished(), networkEstablished: true } })
      await box.getByText("15 / 21 ms").waitFor()
      daemon.changeSlot("eu", { runtime: unestablished() })
      await lineIs(box, "Amsterdam (Connecting…)")
      daemon.changeSlot("eu", { runtime: { ...unestablished(), networkEstablished: true } })
      await box.getByText("15 / 21 ms").waitFor()
    } finally {
      await close()
    }
  })

  test("17. a slot leaving its server says when it closes, and a down one says why", async () => {
    daemon.set({ slots: new Map([["eu", { ...daemon.slot("eu"), leavingBy: new Date(Date.now() + 20_000).toISOString() }]]) })
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText(/^Switching by /).waitFor()
      withUnifi("eu")
      daemon.set({ slots: new Map([["eu", { ...daemon.slot("eu"), leavingBy: null, status: "failed", downReason: "confirmedDead", appliedServer: null, server: null }]]) })
      await page.reload()
      const reason = tile(page, "EU").locator("[data-slot=slot-line] [data-slot=offline-badge]")
      await reason.waitFor()
      assert.equal((await reason.innerText()).trim(), "Offline", "the reason is the line's badge, not muted words")
      assert.equal(await tile(page, "EU").getByText("Offline", { exact: true }).count(), 1, "said once on the tile")
      assert.doesNotMatch(await dot(tile(page, "EU"), "Offline").getAttribute("class"), /bg-success/, "a failed slot never looks like it serves")
    } finally {
      await close()
    }
  })

  /** Holds the page's next write of the slot until `release`, so a check sees the tile while it is out. */
  const holdWrite = async (page, answer = (r) => r.continue()) => {
    let release
    const held = new Promise((done) => { release = done })
    await page.route("**/api/slots/eu", async (r) => { await held; await answer(r) }, { times: 1 })
    return () => release()
  }
  /** Picks an Exit by its menu value, `server:<id>` or `source:<id>`. */
  const pickExit = async (page, value) => {
    await page.getByRole("combobox", { name: "Exit of EU" }).click()
    await page.getByRole("dialog").locator(`[data-value="${value}"]`).click()
  }
  /** The tile's last line: what it shows, and in brackets the sentence a waiting line says to a screen reader and on its card,
   * named by its button. */
  const lineOf = async (box) => {
    const pending = box.locator("[data-slot=slot-line] [role=status] button")
    if ((await pending.count()) === 0) return (await box.innerText()).split("\n").at(-1)
    const shown = (await pending.innerText()).replace(/\s+/g, " ").trim()
    return `${shown ? `${shown} ` : ""}(${await pending.getAttribute("aria-label")})`
  }
  const lineIs = (box, want) => until(async () => (await lineOf(box)) === want, want)

  test("17. a chosen single server shows only the spinner on row 3 while switching, never duplicating the server name above it", async () => {
    daemon.set({ holdReadback: true })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("15 / 21 ms").waitFor()
      const release = await holdWrite(page)
      await pickExit(page, "server:l-fra")
      await lineIs(box, "(Switching…)")
      assert.equal(requests("PUT", "api/slots/eu").length, 0, "before the daemon has the write")
      assert.equal(await box.locator("[data-slot=slot-line] [data-slot=pending-value]").count(), 0, "no skeleton bar where no server name will appear")
      release()
      await until(() => daemon.slot("eu").pending, "the daemon's move")
      await readsAnswered(page, "api/state")
      assert.equal(await lineOf(box), "(Switching to Frankfurt)", "the old server is gone and the single server name is not duplicated on row 3")
      daemon.readback("eu")
      await box.getByText("9 / 13 ms").waitFor()
      assert.doesNotMatch(await box.innerText(), /Switching|Amsterdam/)
    } finally {
      await close()
    }
  })

  test("17. a chosen source shows a skeleton until the daemon names a server, then settles without shifting the server name", async () => {
    daemon.set({ holdReadback: true })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("15 / 21 ms").waitFor()
      const release = await holdWrite(page)
      await pickExit(page, "source:aurora")
      await lineIs(box, "(Switching…)")
      assert.equal(await box.locator("[data-slot=slot-line] [data-slot=pending-value]").count(), 1, "a skeleton where the server will stand")
      release()
      await lineIs(box, "Amsterdam (Switching to Amsterdam)")
      const before = await box.locator("[data-slot=slot-line]").getByText("Amsterdam", { exact: true }).boundingBox()
      daemon.readback("eu")
      await box.getByText("15 / 21 ms").waitFor()
      const after = await box.locator("[data-slot=slot-line]").getByText("Amsterdam", { exact: true }).boundingBox()
      assert.ok(Math.abs(before.x - after.x) <= 0.5 && Math.abs(before.y - after.y) <= 0.5, `server name stays put (${JSON.stringify(before)} -> ${JSON.stringify(after)})`)
      assert.equal(await box.locator("[role=status]").count(), 0, "settled, nothing waits")
    } finally {
      await close()
    }
  })

  test("17. a slot switching to a server while the server list's read has failed says Switching on its line and in its card, never Unknown server", async () => {
    const eu = slotView("eu", 3, { name: "EU", exit: { kind: "server", server: "l-ams" } })
    daemon.set({ slots: new Map([["eu", { ...eu, appliedServer: "l-fra", runtime: { ...eu.runtime, applied: { kind: "up", server: "l-fra" } } }]]), readFails: { "api/servers": 10 } })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await page.getByRole("combobox", { name: "Exit of EU" }).getByText("Server unavailable", { exact: true }).waitFor({ state: "attached" })
      await lineIs(box, "(Switching)")
      await box.locator("[data-slot=slot-line] [role=status] button").click()
      assert.equal((await card(page).innerText()).trim(), "Switching", "its card says the same")
      assert.doesNotMatch(await box.innerText(), /Unknown server/)
    } finally {
      await close()
    }
  })

  test("17. a failed server list stands once over the board with its reason and Retry, each tile's server a quiet dash, and its Retry from the keys reads it again and hands the keys on", async () => {
    const eu = slotView("eu", 3, { name: "EU", exit: { kind: "server", server: "l-ams" } })
    daemon.set({ slots: new Map([["eu", eu]]), readFails: { "api/servers": Infinity } })
    const { page, close } = await open("")
    try {
      const failed = page.locator("[data-slot=main] [data-read-failed]")
      const retry = failed.getByRole("button", { name: "Retry" })
      await retry.waitFor()
      assert.equal(await failed.count(), 1, "one failed read for the server list")
      assert.match(await failed.innerText(), /HTTP 502/)
      assert.ok((await failed.boundingBox()).y < (await board(page).boundingBox()).y, "over the tiles")
      await page.getByRole("combobox", { name: "Exit of EU" }).getByText("Server unavailable", { exact: true }).waitFor({ state: "attached" })
      assert.equal(await board(page).locator("svg[data-fault]").count(), 0, "no failed mark on a tile")
      daemon.set({ readFails: {} })
      await retry.focus()
      await page.keyboard.press("Enter")
      await failed.waitFor({ state: "detached" })
      await page.getByRole("combobox", { name: "Exit of EU" }).getByText("Amsterdam").waitFor()
      await until(() => page.evaluate(() => document.activeElement !== document.body), "the keys handed on, not dropped to the body")
    } finally {
      await close()
    }
  })

  test("17. a write whose answer is lost names the server once a read shows it landed", async () => {
    daemon.set({ holdReadback: true })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("15 / 21 ms").waitFor()
      const release = await holdWrite(page, async (r) => { await r.fetch(); await r.abort("connectionreset") })
      await pickExit(page, "server:l-fra")
      release()
      await until(() => daemon.slot("eu").pending, "the daemon's move")
      await readsAnswered(page, "api/state")
      await lineIs(box, "(Switching to Frankfurt)")
      daemon.readback("eu")
      await box.getByText("9 / 13 ms").waitFor()
    } finally {
      await close()
    }
  })

  test("17. while an Exit pick is out the select keeps it at full strength and takes no other pick, the line under it is Pending, and the pick is named once the daemon has it", async () => {
    daemon.set({ holdReadback: true })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("15 / 21 ms").waitFor()
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/eu", async (r) => { const response = await r.fetch(); await held; await r.fulfill({ response }).catch(() => {}) })
      await pickExit(page, "server:l-fra")
      await until(() => daemon.slot("eu").version === 4, "Frankfurt landed, its answer held")
      await lineIs(box, "(Switching…)")
      const select = page.getByRole("combobox", { name: "Exit of EU" })
      assert.equal(await shownWords(select), "Frankfurt", "the select holds the pick")
      assert.equal(await select.getAttribute("aria-disabled"), "true", "and takes no other")
      assert.equal(await select.evaluate((el) => getComputedStyle(el).opacity), "1", "at full strength: the line is what waits")
      await select.click({ force: true })
      await page.waitForTimeout(200)
      assert.equal(await page.getByRole("dialog").count(), 0, "the menu doesn't open")
      release()
      await lineIs(box, "(Switching to Frankfurt)")
      assert.equal(await select.getAttribute("aria-disabled"), null, "answered, it takes a pick again")
      assert.ok(requests("PUT", "api/slots/eu").every((r) => r.idempotencyKey === requests("PUT", "api/slots/eu")[0].idempotencyKey), "one write, under one key")
      daemon.readback("eu")
      await box.getByText("9 / 13 ms").waitFor()
      assert.equal(await toast(page, "").count(), 0, "an answered pick says nothing")
    } finally {
      await close()
    }
  })

  test("17. from a pick the Exit menu takes no other: Direct by keys, and once it is answered Home, ArrowDown and Enter as the menu fades, writes Direct alone", async () => {
    const { page, close } = await open("")
    try {
      await page.getByRole("combobox", { name: "Exit of EU" }).focus()
      await page.keyboard.press("Enter")
      await page.getByRole("dialog").locator("[cmdk-input]").waitFor()
      await page.keyboard.press("Home")
      await page.keyboard.press("Enter")
      await freeze(page)
      await until(() => requests("PUT", "api/slots/eu").some((r) => r.status === 200), "Direct answered")
      const put = daemon.log().findIndex((r) => r.method === "PUT")
      await until(() => daemon.log().slice(put + 1).some((r) => r.method === "GET" && r.path.endsWith("/api/state") && r.status === 200), "a read of the state after Direct's answer")
      await page.waitForTimeout(200)
      assert.equal(await fading(page).count(), 1, "the menu still on screen, fading")
      await page.keyboard.press("Home")
      await page.keyboard.press("ArrowDown")
      await page.keyboard.press("Enter")
      await page.waitForTimeout(300)
      assert.deepEqual(requests("PUT", "api/slots/eu").map((r) => JSON.parse(r.body).exit), [{ kind: "direct" }], "Direct alone is written")
      await thaw(page)
      await page.locator("[data-radix-popper-content-wrapper]").filter({ has: page.locator("[cmdk-list]") }).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. a tile's name and Exit are one write: while either is out no way into the other takes a press, the pencil, a taken name's Rename and Remove included", async () => {
    const holdPut = async (page) => {
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/eu", async (r) => { if (r.request().method() === "PUT") await held; await r.continue().catch(() => {}) })
      return release
    }
    let { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("15 / 21 ms").waitFor()
      const release = await holdPut(page)
      await pickExit(page, "direct")
      await lineIs(box, "(Switching…)")
      const pencil = box.getByRole("button", { name: "Rename EU", exact: true })
      assert.equal(await pencil.isDisabled(), true, "the pencil takes no press while the pick is out")
      await pencil.click({ force: true })
      assert.equal(await box.getByRole("textbox", { name: "Name of EU" }).count(), 0, "so nothing can be typed that would be dropped")
      release()
      await until(() => pencil.isEnabled(), "answered, the pencil takes a press again")
    } finally {
      await close()
    }

    withUnifi("eu", { trouble: "nameTaken" });
    ({ page, close } = await open(""))
    try {
      const box = tile(page, "EU")
      const fix = box.locator("[data-slot=slot-line]").getByRole("button", { name: "Rename", exact: true })
      await fix.click()
      const release = await holdPut(page)
      await box.getByRole("textbox", { name: "Name of EU" }).fill("EU 2")
      await box.getByRole("textbox", { name: "Name of EU" }).press("Enter")
      await box.getByRole("button", { name: "Rename EU 2", exact: true, disabled: true }).waitFor()
      assert.equal(await fix.isDisabled(), true, "a taken name's Rename takes no press while the rename is out")
      release()
      await until(() => daemon.slot("eu").name === "EU 2", "the rename lands")
    } finally {
      await close()
    }

    daemon.reset()
    withUnifi("eu", { client: "deleted" });
    ({ page, close } = await open(""))
    try {
      const box = tile(page, "EU")
      const remove = box.getByRole("button", { name: "Remove", exact: true })
      await remove.waitFor()
      const release = await holdPut(page)
      await box.getByRole("button", { name: /^Rename/ }).click()
      await box.getByRole("textbox").fill("EU 3")
      await box.getByRole("textbox").press("Enter")
      await box.getByRole("button", { name: /^Rename/, disabled: true }).waitFor()
      assert.equal(await remove.isDisabled(), true, "Remove takes no press while the rename is out")
      assert.equal(await box.getByRole("button", { name: /^Delete / }).isDisabled(), true, "nor the trash")
      assert.equal(await remove.locator("[data-slot=spinner]").count(), 0, "and the rename's Pending stays at the name")
      release()
      // Finish the held PUT before the next test resets the same daemon and seeds EU.
      await until(() => daemon.slot("eu").name === "EU 3", "the last rename lands")
    } finally {
      await close()
    }
  })

  test("17. an Exit pick out is the tile's line before anything the slot is in, a disabled VPN Client's Enable included, which comes back once it is answered", async () => {
    withUnifi("eu", { client: "disabled" })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("VPN Client disabled", { exact: true }).waitFor()
      const disabled = box.locator("[data-slot=slot-line] > span").first()
      assert.equal(await disabled.locator("svg").count(), 0, "plain amber words without a redundant icon")
      assert.equal(await toneOf(disabled), "warn")
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/eu", async (r) => { await held; await r.continue().catch(() => {}) })
      await pickExit(page, "direct")
      await lineIs(box, "(Switching…)")
      assert.equal(await box.getByRole("button", { name: "Enable" }).count(), 0, "the pick's Pending stands in the line, not the client's trouble")
      release()
      await box.getByText("VPN Client disabled", { exact: true }).waitFor()
      await box.getByRole("button", { name: "Enable" }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. an Exit another tab sets after the pick landed is what the tile shows, though the server list is still read", async () => {
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("15 / 21 ms").waitFor()
      let release
      const held = new Promise((done) => { release = done })
      await page.route((url) => url.pathname.endsWith("/api/servers"), async (r) => { await held; await r.continue().catch(() => {}) })
      await page.reload()
      await box.waitFor()
      await pickExit(page, "block")
      await until(() => requests("PUT", "api/slots/eu").at(-1)?.status === 200, "the pick answered")
      daemon.changeSlot("eu", { exit: { kind: "direct" } })
      const select = page.getByRole("combobox", { name: "Exit of EU" })
      await until(async () => (await shownWords(select)) === "Direct", "the select shows the other tab's Exit")
      await until(async () => !/Switching/.test(await lineOf(box)), "and the line no longer speaks of the pick")
      release()
    } finally {
      await close()
    }
  })

  test("17. picks on two tiles refused at once each settle their own tile, with a toast each naming the Exit it refused", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      daemon.set({ slots: new Map([...daemon.slots().map((x) => [x.id, x]), ["lab", { ...daemon.slot("eu"), id: "lab", name: "Lab", unifi: { ...daemon.slot("eu").unifi, name: "Lab", interface: "pxa2" } }]]) })
      await page.reload()
      await tile(page, "Lab").waitFor()
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/*", async (r) => { await held; await r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "serverGone", message: "That server is gone." }) }) })
      await pickExit(page, "server:l-fra")
      await page.getByRole("dialog").waitFor({ state: "detached" })
      await page.getByRole("combobox", { name: "Exit of Lab" }).click()
      await page.getByRole("dialog").locator('[data-value="server:l-par"]').click()
      await lineIs(tile(page, "EU"), "(Switching…)")
      await lineIs(tile(page, "Lab"), "(Switching…)")
      release()
      await toast(page, "Frankfurt").waitFor()
      await toast(page, "Paris").waitFor()
      assert.equal(await page.locator("[data-sonner-toast]").filter({ hasText: /\b(EU|Lab)\b/ }).count(), 0, "neither toast names the slot whose pick was refused")
      for (const name of ["EU", "Lab"]) await until(async () => !/Switching/.test(await lineOf(tile(page, name))), `${name}'s line back`)
      assert.equal(await shownWords(page.getByRole("combobox", { name: "Exit of Lab" })), "All Aurora", "each select back to what is stored")
    } finally {
      await close()
    }
  })

  test("17. on a phone the toasts cover nothing they report on, and the board's Add scrolls clear of them; past three they stack", async () => {
    const names = ["Alpha", "Bravo", "Charlie", "Delta"]
    const slots = names.map((name, i) => {
      const v = slotView(name.toLowerCase(), 1, { name, exit: { kind: "group", group: "all-aurora" } })
      return [v.id, { ...v, createdAt: new Date(Date.now() + i * 60_000).toISOString(), unifi: { ...v.unifi, interface: `pxa${i + 2}` } }]
    })
    daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ...slots]) })
    const { page, close } = await open("", { width: 390, clock: true })
    try {
      await tile(page, "Delta").waitFor()
      await page.route("**/api/slots/*", (r) => (r.request().method() === "PUT" ? r.abort() : r.continue()))
      const shown = page.locator("[data-sonner-toast]:not([data-removed=true]):not([data-visible=false])")
      const top = async () => Math.min(...(await shown.evaluateAll((all) => all.map((t) => t.getBoundingClientRect().top))))
      const clear = async (name) => {
        const box = await tile(page, name).boundingBox()
        return box.y + box.height <= await top()
      }
      for (const name of ["Delta", "Charlie"]) {
        await page.getByRole("combobox", { name: `Exit of ${name}` }).click()
        await page.getByRole("dialog").locator('[data-value="direct"]').click()
        await page.getByRole("dialog").waitFor({ state: "detached" })
      }
      await page.clock.fastForward(31_000)
      await toast(page, "Charlie").waitFor()
      await page.waitForTimeout(600)
      assert.ok(await clear("Delta") && await clear("Charlie"), "each box a toast reports on stands clear of the toasts")
      await page.locator("[data-scroller]").evaluate((el) => el.scrollTo({ top: el.scrollHeight }))
      await page.waitForTimeout(300)
      const last = await boxes(page).last().boundingBox()
      assert.ok(last.y + last.height <= await top(), "the last connection scrolls clear of the toasts")
      for (const name of ["Bravo", "Alpha"]) {
        await page.getByRole("combobox", { name: `Exit of ${name}` }).click()
        await page.getByRole("dialog").locator('[data-value="direct"]').click()
        await page.getByRole("dialog").waitFor({ state: "detached" })
      }
      await page.clock.fastForward(31_000)
      await toast(page, "Alpha").waitFor()
      await until(async () => (await page.locator("[data-sonner-toast][data-expanded=false]").count()) === 4, "four toasts stack collapsed")
    } finally {
      await close()
    }
  })

  test("17. an Exit pick with no answer for 30 s ends: the tile shows a fresh read, the toast says timed out, and Retry sends the same pick under its key", async () => {
    const { page, close } = await open("", { clock: true })
    try {
      const box = tile(page, "EU")
      await box.getByText("15 / 21 ms").waitFor()
      let down = true
      await page.route("**/api/slots/eu", (r) => (down ? r.abort() : r.continue()))
      await pickExit(page, "server:l-fra")
      await lineIs(box, "(Switching…)")
      await page.clock.fastForward(31_000)
      const said = toast(page, "timed out")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "EU timed out Retry")
      await until(async () => !/Switching/.test(await lineOf(box)), "the tile shows a fresh read")
      assert.equal(await shownWords(page.getByRole("combobox", { name: "Exit of EU" })), "All Aurora")
      down = false
      await said.getByRole("button", { name: "Retry" }).click()
      await until(() => daemon.slot("eu").exit.server === "l-fra", "Retry lands the pick")
      const keys = new Set(requests("PUT", "api/slots/eu").map((r) => r.idempotencyKey))
      assert.equal(keys.size, 1, "under the key every attempt had")
    } finally {
      await close()
    }
  })

  test("17. a chosen source names no server while the server list is unread and the daemon keeps the old server", async () => {
    const borealis = { ...source(1), id: "borealis", name: "Borealis", firstChoice: "l-osl", order: ["l-osl"] }
    daemon.set({ catalogue: [...daemon.catalogue(), server("l-osl", "Oslo", "NO", 30, { source: "borealis" })], sources: new Map([...daemon.sources().map((x) => [x.id, x]), ["borealis", borealis]]) })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("15 / 21 ms").waitFor()
      let release
      const held = new Promise((done) => { release = done })
      await page.route((url) => url.pathname.endsWith("/api/servers"), async (r) => { await held; await r.continue() })
      await page.reload()
      await box.waitFor()
      await pickExit(page, "source:borealis")
      await until(() => daemon.slot("eu").exit.source === "borealis", "Borealis landed")
      await until(() => requests("PUT", "api/slots/eu").at(-1)?.status === 200, "Borealis answered")
      await readsAnswered(page, "api/state")
      assert.deepEqual([daemon.slot("eu").server, daemon.slot("eu").appliedServer, daemon.slot("eu").pending], ["l-ams", "l-ams", false], "the daemon kept Amsterdam")
      assert.equal(await lineOf(box), "(Loading servers…)", "an unread server isn't taken as Borealis's")
      release()
      await readsAnswered(page, "api/servers")
      await lineIs(box, "(Switching to Borealis)")
      assert.doesNotMatch(await box.innerText(), /Amsterdam/, "Amsterdam read as Aurora's")
    } finally {
      await close()
    }
  })

  test("17. a refused Exit write gives the tile's line back", async () => {
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await box.getByText("15 / 21 ms").waitFor()
      const before = await lineOf(box)
      const release = await holdWrite(page, (r) => r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "serverGone", message: "That server is gone." }) }))
      await pickExit(page, "server:l-fra")
      await lineIs(box, "(Switching…)")
      release()
      await toast(page, "server removed").waitFor()
      await until(async () => (await lineOf(box)) === before, `the line back to ${before}`)
      assert.equal(daemon.slot("eu").exit.kind, "group")
    } finally {
      await close()
    }
  })

  test("17. a change the runtime hasn't read back is the tile's Pending line, its server muted and the spinner, its sentence in the line's name, and no word on the page", async () => {
    const eu = daemon.slot("eu")
    daemon.set({ slots: new Map([["eu", { ...eu, pending: true }]]) })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await lineIs(box, `Amsterdam (Switching to Amsterdam)`)
      const line = box.locator("[data-slot=slot-line]")
      assert.equal(await line.locator("[data-slot=spinner]").count(), 1, "the spinner where the ping goes")
      assert.doesNotMatch(await line.innerText(), /Applying|Switching/, "the sentence is the line's name and card, not words on the page")
    } finally {
      await close()
    }
  })

  test("17. a slot waiting for its first server waits, saying Checking servers…, with a quiet dot", async () => {
    daemon.set({ slots: new Map([["eu", { ...daemon.slot("eu"), status: "checking", downReason: null, server: null, appliedServer: null }]]) })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      await lineIs(box, "(Checking servers…)")
      assert.doesNotMatch(await box.locator("[data-slot=slot-line]").innerHTML(), /text-(warning|destructive)/, "nothing is wrong yet")
      const colour = await dot(box, "Checking").getAttribute("class")
      assert.match(colour, /border-muted-foreground\/40/, "a faint ring, not a dot, so it reads apart from green by its shape")
      assert.match(colour, /animate-pulse/, "it is under way")
      assert.doesNotMatch(colour, /bg-/, "unfilled")
      assert.doesNotMatch(await box.innerText(), /No available server|Failed/)
    } finally {
      await close()
    }
  })

  test("17. a slot whose VPN Client UniFi deleted says why on a tap or the keys, not on a hover alone", async () => {
    withUnifi("eu", { client: "deleted" })
    for (const width of [1280, 360]) {
      const touch = width < 640
      const { page, close } = await open("", { width, touch })
      try {
        const deleted = tile(page, "EU").getByRole("button", { name: /^Deleted/ })
        await deleted.waitFor()
        assert.equal(await deleted.getAttribute("title"), null, `${width} px: no hover-only title`)
        if (touch) await deleted.tap()
        else await deleted.focus()
        await until(async () => (await card(page).innerText().catch(() => "")).trim() === "Deleted in UniFi, with its Policy Table routes", `${width} px: its card says why`)
      } finally {
        await close()
      }
    }
  })

  test("17. removing a slot whose VPN Client UniFi deleted is Go's call, and its refusal says why", async () => {
    withUnifi("eu", { client: "deleted" })
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("Deleted", { exact: true }).waitFor()
      await page.route("**/api/slots/eu", (r) => r.request().method() === "DELETE" ? r.fulfill({ status: 409, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "referenced", reason: "routed", message: "UniFi routes still point at this slot." }) }) : r.continue())
      await tile(page, "EU").getByRole("button", { name: "Remove" }).click()
      await toast(page, "still routed").waitFor()
      assert.ok(daemon.slot("eu"))
    } finally {
      await close()
    }
  })
})

describe("Dashboard", () => {
  test("17. a foreign client is no warning", async () => {
    daemon.set({ vpnClients: clients("Office WireGuard") })
    const { page, close } = await open("")
    try {
      await dot(board(page), "Serving").first().waitFor()
      assert.equal(await page.getByLabel("Notices").count(), 0)
    } finally {
      await close()
    }
  })

  test("17. the root is the one board, and the old pages are gone", async () => {
    const { page, close } = await open("")
    try {
      await board(page).waitFor()
      assert.equal(await nav(page).getByRole("link", { name: "Dashboard" }).count(), 1)
      assert.equal(await nav(page).getByRole("link", { name: "Overview" }).count(), 0)
      assert.equal(await nav(page).getByRole("link", { name: "Slots" }).count(), 0)
      await page.goto(daemon.url + "slots")
      await page.locator("header").getByRole("heading", { name: "Not found" }).waitFor()
      await page.locator("[data-slot=empty]").getByRole("link", { name: "Dashboard" }).waitFor()
      assert.equal(page.url(), daemon.url + "slots", "no redirect")
      for (const gone of ["sources/nothing", "groups/nothing", "routes/nothing", "rulesets/nothing"]) {
        await page.goto(daemon.url + gone)
        await page.locator("[data-slot=empty]").getByRole("link", { name: "Dashboard" }).waitFor()
        assert.equal(await page.locator("header h1").innerText(), "Not found", `${gone}: an address that names no source, group, route or ruleset is titled as one the page doesn't have`)
      }
    } finally {
      await close()
    }
  })

  const stepsOf = async (empty) => (await empty.getByRole("listitem").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim())

  test("a ready but empty Dashboard keeps the completed source step until a first connection", async () => {
    daemon.set({ slots: new Map(), vpnClients: clients() })
    const { page, close } = await open("")
    try {
      const onboarding = page.locator("[data-slot=onboarding]")
      await onboarding.waitFor()
      assert.equal(await onboarding.locator("[data-done]").count(), 1)
      await chooseConnection(page, /VPN Client/)
      await newSlot(page).waitFor()
      assert.equal(await onboarding.count(), 1, "setup stays behind the dialog")
      await createSlot(page).click()
      await tile(page, "Client 1").waitFor()
      assert.equal(await onboarding.count(), 0)
      await until(() => addConnection(page).evaluate((el) => el === document.activeElement), "focus follows Add to the toolbar")
    } finally {
      await close()
    }
  })

  test("on a phone a new connection below the fold is brought into view", async () => {
    daemon.set({ vpnClients: clients("Work", "Home", "TV", "Office", "Guest") })
    const { page, close } = await open("", { width: 390, height: 640, touch: true })
    try {
      await chooseConnection(page, /VPN Client/)
      await createSlot(page).tap()
      const created = tile(page, "Client 1")
      await created.waitFor()
      await until(() => created.evaluate((el) => el === document.activeElement && el.getBoundingClientRect().bottom <= innerHeight), "the new client in view and focused")
      assert.equal(creates().length, 1)
    } finally {
      await close()
    }
  })

  test("a fresh gateway can create a LAN proxy without a source or key", async () => {
    daemon.set({ sources: new Map(), slots: new Map(), groups: new Map(), unifiTrouble: "noKey" })
    const { page, close } = await open("")
    try {
      const onboarding = page.locator("[data-slot=onboarding]")
      await onboarding.waitFor()
      await chooseConnection(page, /Proxy/)
      const dialog = page.getByRole("dialog", { name: "New proxy" })
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await dialog.waitFor({ state: "detached" })
      await board(page).getByText(/:1080/).waitFor()
      assert.equal(creates().length, 1)
      assert.equal(await onboarding.count(), 0)
    } finally {
      await close()
    }
  })

  test("Get started keeps Add source on the Dashboard and hands focus to the one Add connection button", async () => {
    daemon.set({ sources: new Map(), slots: new Map(), groups: new Map(), unifiTrouble: "noKey" })
    const { page, close } = await open("")
    try {
      const onboarding = page.locator("[data-slot=onboarding]")
      await onboarding.waitFor()
      assert.deepEqual(await stepsOf(onboarding), [
        "1 Add a server source Paste a subscription URL or server links Add source",
        "2 Add a connection Network, VPN Client, Proxy, Port forward or UniFi OS Add connection",
      ])
      assert.ok((await onboarding.boundingBox()).height < 320)
      assert.equal(await page.locator("header [data-slot=unifi-cue]").count(), 0)
      assert.equal(await page.locator("[data-slot=add-connection]").count(), 1)
      const source = onboarding.getByRole("button", { name: "Add source" })
      const connection = addConnection(onboarding)
      assert.equal(await source.getAttribute("data-variant"), "default")
      assert.equal(await connection.getAttribute("data-variant"), "outline")
      await source.click()
      const dialog = page.getByRole("dialog", { name: "Add source" })
      await dialog.getByLabel("URL or servers", { exact: true }).fill("https://sub.example.com/api/sub/abc")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await dialog.waitFor({ state: "detached" })
      await until(() => connection.evaluate((el) => el === document.activeElement), "step 2 has focus")
      assert.equal(page.url(), daemon.url)
      assert.equal(await connection.getAttribute("data-variant"), "default")
      assert.equal(await onboarding.getByRole("img", { name: "Done" }).count(), 1)
      assert.equal((await stepsOf(onboarding))[0], "Source added")
      await chooseConnection(page, /^Network$/)
      const network = page.getByRole("dialog", { name: "New network" })
      await network.getByText("Choose an exit to route traffic. Direct keeps traffic on UniFi.").waitFor()
      await page.keyboard.press("Escape")
      await until(() => connection.evaluate((el) => el === document.activeElement), "the form returns focus to step 2")
    } finally { await close() }
  })

  test("a first step's button stands beside its words, and on a phone fills a row under them", async () => {
    daemon.set({ sources: new Map(), slots: new Map(), groups: new Map(), unifiTrouble: "noKey" })
    const { page, close } = await open("", { width: 480 })
    try {
      const steps = page.locator("[data-slot=onboarding]").getByRole("listitem")
      const [source, connection] = [steps.first(), steps.last()].map((step) => step.locator("> span").first())
      const parts = { source, "Add source": steps.first().getByRole("button"), connection, "Add connection": steps.last().getByRole("button") }
      await steps.first().waitFor()
      for (const [width, lines] of [[480, ["source · Add source", "connection · Add connection"]], [390, ["source", "Add source", "connection", "Add connection"]]]) {
        await page.setViewportSize({ width, height: 844 })
        assert.deepEqual(await linesOf(parts), lines, `${width} px`)
      }
    } finally { await close() }
  })

  test("Add → Source from the sidebar still opens the source over an empty Dashboard", async () => {
    daemon.set({ sources: new Map(), slots: new Map(), groups: new Map(), vpnClients: clients() })
    const { page, close } = await open("")
    try {
      await page.locator("[data-slot=onboarding]").waitFor()
      await addMenu(page, "Source")
      const dialog = page.getByRole("dialog", { name: "Add source" })
      await dialog.getByLabel("URL or servers", { exact: true }).fill("https://sub.example.com/api/sub/abc")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await page.waitForURL(/\/sources\/[^/]+$/)
    } finally { await close() }
  })

  for (const locale of ["en-US", "ru-RU"]) {
    test(`Add connection at 360 and 390 px in ${locale} keeps all five hints and describes the key action`, async () => {
      daemon.set({ sources: new Map(), slots: new Map(), groups: new Map(), unifiTrouble: "noKey" })
      const { page, close } = await open("", { locale, touch: true, width: 360, height: 740 })
      try {
        const ru = locale === "ru-RU"
        const button = page.locator("[data-slot=onboarding] [data-slot=add-connection]")
        const menu = page.getByRole("menu")
        for (const width of [360, 390]) {
          await page.setViewportSize({ width, height: 740 })
          assert.equal(await button.innerText(), ru ? "Добавить подключение" : "Add connection")
          await button.tap()
          await menu.waitFor()
          const rows = await menu.evaluate(async (el, ru) => {
            await document.fonts.ready
            await Promise.allSettled(el.getAnimations().map((a) => a.finished))
            return [...el.querySelectorAll("[role=menuitem], [role=separator]")].map((row) => {
              if (!row.dataset.add) return null
              /* One line each, but for the longest in Russian on the narrower phone. */
              const lines = ru && innerWidth === 360 && row.dataset.add === "smartDns" ? 2 : 1
              const [hint, status] = row.getAttribute("aria-describedby").split(" ").map((id) => document.getElementById(id))
              const box = row.getBoundingClientRect()
              const title = hint.previousElementSibling.firstElementChild.getBoundingClientRect()
              const icon = row.querySelector("svg").getBoundingClientRect()
              const line = hint.getBoundingClientRect()
              return {
                aligned: icon.right < title.left && title.left === line.left && title.bottom <= line.top,
                kind: row.dataset.add, name: row.getAttribute("aria-label"), hint: hint.innerText, status: status?.innerText,
                fits: box.left >= 0 && box.right <= innerWidth && row.scrollWidth <= row.clientWidth && hint.offsetHeight <= Math.ceil(lines * parseFloat(getComputedStyle(hint).lineHeight)),
              }
            })
          }, ru)
          assert.deepEqual(rows.map((row) => row?.kind ?? null), ["smartDns", "client", null, "proxy", "forward", null, "gateway"])
          assert.ok(rows.every((row) => !row || (row.name && row.hint && row.fits && row.aligned)), JSON.stringify(rows))
          assert.equal(rows[0].hint, ru ? "Без настройки UniFi · быстрее, мимо Policy Table" : "No UniFi setup · faster, skips Policy Table")
          assert.equal(rows[1].hint, ru ? "Через Policy Table · нативный, медленнее" : "Uses Policy Table · native UniFi, slower")
          assert.equal(rows[1].name, ru ? "VPN-клиент" : "VPN Client")
          assert.equal(rows[1].status, ru ? "Добавить API-ключ" : "Add API key")
          await page.keyboard.press("Escape")
          await menu.waitFor({ state: "detached" })
        }
      } finally { await close() }
    })
  }

  test("a saved unread client shows its serving exit and qualifies removal from UniFi", async () => {
    withUnifi("eu", { known: false, client: "none" })
    daemon.set({ unifiTrouble: "noKey" })
    const { page, close } = await open("")
    try {
      const eu = tile(page, "EU")
      await eu.getByText("Amsterdam").waitFor()
      await dot(eu, "Serving").waitFor()
      await eu.getByRole("button", { name: "Delete EU" }).click()
      await asking(page).getByText(/may remain in UniFi until sync resumes/).waitFor()
    } finally { await close() }
  })

  test("17. a board with no source and no client of ours still shows the VPN Clients UniFi manages", async () => {
    daemon.set({ sources: new Map(), slots: new Map(), groups: new Map(), vpnClients: clients("Office WireGuard") })
    const { page, close } = await open("")
    try {
      await board(page).getByRole("group", { name: "Office WireGuard", exact: true }).waitFor()
      assert.equal(await page.locator("[data-slot=onboarding]").count(), 0)
    } finally {
      await close()
    }
  })

  for (const [unifiTrouble, way] of [["noKey", "Add API key"], ["keyRefused", "Replace API key"]]) {
    test(`17. with clients on the board and ${unifiTrouble}, the connection menu offers ${way}, opening Settings at UniFi with the keys in the key's field`, async () => {
      daemon.set({ unifiTrouble })
      const { page, close } = await open("")
      try {
        await addConnection(page).click()
        await connectionKind(page, /VPN Client/).getByText(way).click()
        await page.waitForURL(/\/settings#unifi$/)
        await until(() => page.locator("#unifi-key").evaluate((el) => el === document.activeElement), "the key's field has the keys")
      } finally {
        await close()
      }
    })
  }

  test("a dialog, a menu and a card keep no empty strip for a scrollbar, where scrollbars take room", async () => {
    const { page, close } = await open("")
    try {
      const strip = (surface) => surface.evaluate((el) => getComputedStyle(el).scrollbarGutter)
      const remove = tile(page, "EU").getByRole("button", { name: "Delete EU" })
      await remove.hover()
      const tip = page.getByRole("tooltip", { includeHidden: true })
      await tip.waitFor()
      assert.equal(await strip(tip), "auto", "a card")
      await remove.click()
      await asking(page).waitFor()
      assert.equal(await strip(asking(page)), "auto", "an ask")
      await page.keyboard.press("Escape")
      await addConnection(page).click()
      assert.equal(await strip(page.getByRole("menu")), "auto", "a menu")
      await connectionKind(page, /Proxy/).click()
      assert.equal(await strip(page.getByRole("dialog", { name: "New proxy" })), "auto", "a form")
    } finally {
      await close()
    }
  })

  test("17. UniFi's limit blocks a ninth VPN Client but leaves other types available", async () => {
    const ours = Array.from({ length: 6 }, (_, i) => [`s${i}`, { ...slotView(`s${i}`, 1, { name: `S${i}`, exit: { kind: "block" } }), createdAt: new Date(Date.now() + i * 1000).toISOString() }])
    daemon.set({ slots: new Map(ours), vpnClients: clients("Office", "Lab") })
    const { page, close } = await open("")
    try {
      await addConnection(page).click()
      await page.getByRole("menu").getByText(/8 of 8/).first().waitFor()
      assert.equal(await connectionKind(page, /VPN Client/).isDisabled(), true)
      assert.equal(await connectionKind(page, /Port forward/).isEnabled(), true)
      await connectionKind(page, /Proxy/).click()
      await page.getByRole("dialog", { name: "New proxy" }).waitFor()
      assert.equal(creates().length, 0)
    } finally {
      await close()
    }
  })

  test("17. UniFi's limit counts its VPN Clients alone: Gateway services, a proxy and a forward take none of it", async () => {
    const at = (i) => new Date(Date.now() + i * 1000).toISOString()
    const ours = (n) => Array.from({ length: n }, (_, i) => [`s${i}`, { ...slotView(`s${i}`, 1, { name: `S${i}`, exit: { kind: "block" } }), createdAt: at(i) }])
    const LAN = { interfaces: [BR0.name] }
    const listeners = [
      ["socks", { ...slotView("socks", 1, { name: "Proxy", exit: { kind: "direct" }, ingress: { kind: "proxy", ...LAN, port: 1080, allow: [], username: "", udp: false } }), createdAt: at(10) }],
      ["nas", { ...slotView("nas", 1, { name: "Forward", exit: { kind: "direct" }, ingress: { kind: "forward", ...LAN, port: 2222, allow: [], target: "192.168.1.20", targetPort: 22, network: "tcp" } }), createdAt: at(11) }],
    ]
    for (const [n, full] of [[5, false], [6, true]]) {
      daemon.reset()
      daemon.set({ slots: new Map([...ours(n), ...listeners]), vpnClients: clients("Office", "Lab") })
      daemon.setGateway({ row: gatewayRow(1, { kind: "direct" }) })
      const { page, close } = await open("")
      try {
        await tile(page, "S0").waitFor()
        await addConnection(page).click()
        assert.equal(await connectionKind(page, /VPN Client/).isDisabled(), full)
        if (full) await page.getByRole("menu").getByText(/8 of 8/).first().waitFor()
        assert.equal(await connectionKind(page, /Proxy/).isEnabled(), true)
      } finally {
        await close()
      }
    }
  })

  test("17. each trouble lives with what it describes: no strip over the board, the WAN on the globe, a disabled client on its box with Enable, a failed slot's dot as red as its words", async () => {
    daemon.set({ vpnClients: clients(), wan: "down" })
    withUnifi("eu", { client: "disabled" })
    const { page, close } = await open("")
    try {
      const eu = tile(page, "EU")
      await eu.getByText("VPN Client disabled", { exact: true }).waitFor()
      await eu.getByRole("button", { name: "Enable" }).waitFor()
      await page.locator("header").getByRole("button", { name: "WAN down" }).waitFor()
      assert.equal(await page.getByLabel("Notices").count(), 0, "no strip")
      assert.equal(await page.getByRole("alert").count(), 0, "no alert over the board")
      withUnifi("eu")
      daemon.set({ slots: new Map([["eu", { ...daemon.slot("eu"), status: "failed", downReason: "confirmedDead", appliedServer: null, server: null }]]) })
      await page.reload()
      const reason = eu.locator("[data-slot=slot-line] [data-slot=offline-badge]")
      await reason.waitFor()
      assert.equal((await reason.innerText()).trim(), "Offline")
      assert.match(await dot(eu, "Offline").getAttribute("class"), /bg-destructive/, "the dot is as red as its words")
    } finally {
      await close()
    }
  })

  test("17. what UniFi couldn't do for one VPN Client stands on its box in amber Trouble words, a taken name with Rename, which opens the name, and what only UniFi ends with a card that says how and opens its settings; a client kept for its routes says so on its row; the view carries no sentences", async () => {
    const shown = { nameTaken: "Name in use", limitReached: "Limit reached", refused: "UniFi refused" }
    const about = {
      limitReached: ["UniFi allows 8 VPN Clients, and all are taken.", "Delete one you don’t need in UniFi. This one is then created within a minute."],
      refused: ["UniFi didn’t accept this VPN Client’s settings.", "They are sent again every minute. The gateway’s log says why."],
    }
    for (const [trouble, words] of Object.entries(shown)) {
      daemon.set({ vpnClients: { known: true, limit: 8, foreign: [{ id: "n-kept", name: "Old EU", enabled: true, retained: true, routes: [{ name: "Guest VPN", kind: "traffic route", enabled: true, killSwitch: true }], trouble: "routed" }] } })
      withUnifi("eu", { trouble, client: trouble === "nameTaken" ? "present" : "none" })
      const { page, close } = await open("")
      try {
        const eu = tile(page, "EU")
        const said = eu.locator("[data-slot=slot-line]").getByText(words, { exact: true })
        await said.waitFor()
        assert.equal(await toneOf(said), "warn", `${trouble}: amber`)
        const fixes = await eu.locator("[data-slot=slot-line]").getByRole("button").allInnerTexts()
        assert.deepEqual(fixes, [trouble === "nameTaken" ? "Rename" : words], `${trouble}: its fix where the page has one, or the words that open its card`)
        if (trouble === "nameTaken") {
          const fix = eu.getByRole("button", { name: "Rename", exact: true })
          assert.match(await fix.getAttribute("data-variant") ?? await fix.getAttribute("class"), /outline/, "the small outline button, as every fix's")
          await fix.click()
          const field = eu.getByRole("textbox", { name: "Name of EU" })
          await field.waitFor()
          assert.ok(await field.evaluate((el) => el === document.activeElement), "the name's field, focused")
          await page.keyboard.press("Escape")
        } else {
          await said.click()
          const why = page.getByRole("dialog", { name: words, exact: true })
          for (const line of about[trouble]) await why.getByText(line, { exact: true }).waitFor()
          const way = why.getByRole("link", { name: "Open UniFi settings" })
          assert.equal(await way.getAttribute("href"), "/network/default/settings")
          await page.keyboard.press("Escape")
          await why.waitFor({ state: "detached" })
        }
        const kept = board(page).getByRole("group", { name: "Old EU", exact: true })
        assert.equal(await toneOf(kept.getByText("Still routed", { exact: true })), "warn", "a kept client says what keeps it")
        assert.equal(await kept.getByText("Managed in UniFi").count(), 0)
        await kept.getByText("Guest VPN").waitFor()
        daemon.set({ vpnClients: clients() })
        await kept.getByRole("button", { name: "Check again" }).click()
        await kept.waitFor({ state: "detached" })
        const body = await page.evaluate(async (url) => (await fetch(url + "api/state")).json(), daemon.url)
        assert.ok(!("warnings" in body), "the view has no warnings")
      } finally {
        await close()
      }
    }
  })

  /** Whether two parts of a card stand on one line: their boxes share a band of its height. */
  const sameLine = async (a, b) => {
    const [x, y] = [await a.boundingBox(), await b.boundingBox()]
    return x.y < y.y + y.height && y.y < x.y + x.height
  }
  const cardWords = async (page) => (await card(page).innerText()).replace(/\s+/g, " ").trim()
  const slotCreates = () => daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(BASE + "api/slots/"))

  for (const width of [1280, 390]) {
    test(`20. at ${width}, a missing key with clients is amber and a refused key red, whose card is one line, "UniFi", the trouble and Settings on it, opening Settings at UniFi; only the affected kind is unavailable in Add`, async () => {
      const { page, close } = await open("", { width })
      try {
        const header = page.locator("header")
        await header.getByRole("button", { name: "Theme" }).waitFor()
        assert.equal(await header.getByRole("button", { name: /^UniFi/ }).count(), 0, "no mark while UniFi makes VPN Clients")
        await addConnection(page).waitFor()
        for (const [trouble, words] of [["noKey", "No API key"], ["keyRefused", "Key refused"]]) {
          daemon.set({ unifiTrouble: trouble })
          await page.goto(daemon.url)
          const mark = header.getByRole("button", { name: `UniFi: ${words}`, exact: true })
          await mark.waitFor()
          assert.equal((await mark.innerText()).trim(), width >= 640 ? `UniFi: ${words}` : "", `${trouble}: the trouble in words beside the router from 640px, a mark with none under it`)
          const colour = trouble === "noKey" ? /text-warning/ : /text-destructive/
          assert.match(await mark.locator("svg").first().getAttribute("class"), colour)
          const cue = mark.locator("[data-slot=unifi-cue]")
          assert.equal(await cue.isVisible(), width < 640, `${trouble}: its corner cue where its words hide`)
          assert.match(await cue.locator("svg").getAttribute("class"), trouble === "noKey" ? /lucide-minus .*text-warning/ : /lucide-x .*text-destructive/)
          await addConnection(page).click()
          await connectionKind(page, /VPN Client/).getByText(trouble === "noKey" ? "Add API key" : "Replace API key").waitFor()
          assert.equal(await connectionKind(page, /Proxy/).isEnabled(), true)
          await page.keyboard.press("Escape")
          await mark.click()
          const settings = card(page).getByRole("link", { name: "Settings" })
          await settings.waitFor()
          assert.equal(await cardWords(page), `UniFi ${words} Settings`)
          assert.ok(await sameLine(card(page).getByText("UniFi", { exact: true }), settings) && await sameLine(card(page).getByText(words, { exact: true }), settings))
          assert.equal(slotCreates().length, 0, `${trouble}: no slot was created`)
          await card(page).getByRole("link", { name: "Settings" }).click()
          await page.waitForURL(/\/settings#unifi$/)
          assert.match(await page.locator("#unifi").getByText(words, { exact: true }).getAttribute("class"), colour)
          assert.equal(await card(page).count(), 0, `${trouble}: the card went with the link`)
        }
        daemon.set({ unifiTrouble: null, vpnClients: clients() })
        await page.goto(daemon.url + "settings")
        await until(async () => (await page.locator("#unifi").locator("[data-slot=unifi-heading]").innerText()).replace(/\s+/g, " ").trim() === "UniFi Connected", "UniFi accepted: the name and Connected, no trouble's words")
        assert.equal(await header.getByRole("button", { name: /^UniFi/ }).count(), 0, "the mark goes with the trouble")
      } finally {
        await close()
      }
    })

    test(`20. at ${width}, UniFi not answering is an amber mark whose card is a plain card of rows, "UniFi" "Not answering" and "Last answered" with the time, and no button; Add shows the reason beside the VPN Client`, async () => {
      const answered = new Date(Date.now() - 5 * 60e3).toISOString()
      daemon.set({ unifiTrouble: "notAnswering", unifiAcceptedAt: answered })
      const { page, close } = await open("", { width })
      try {
        const at = await page.evaluate((iso) => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }), answered)
        const mark = page.locator("header").getByRole("button", { name: `UniFi: Not answering. Last answered ${at}`, exact: true })
        await mark.waitFor()
        assert.equal((await mark.innerText()).trim(), width >= 640 ? "UniFi not answering" : "", "the trouble in words beside the router from 640px, a mark with none under it")
        assert.match(await mark.locator("svg").first().getAttribute("class"), /text-warning/, "in amber")
        const cue = mark.locator("[data-slot=unifi-cue]")
        assert.equal(await cue.isVisible(), width < 640, "its corner cue where its words hide")
        assert.match(await cue.locator("svg").getAttribute("class"), /lucide-minus .*text-warning/, "an amber dash")
        await addConnection(page).click()
        assert.equal(await connectionKind(page, /VPN Client/).isDisabled(), true)
        assert.match(await page.getByRole("menu").innerText(), /not answering/i)
        await page.keyboard.press("Escape")
        await mark.click()
        await until(async () => (await cardWords(page).catch(() => "")) === `UniFi Not answering Last answered ${at}`, "the trouble and when UniFi last answered")
        assert.deepEqual(await card(page).locator("[data-slot=row] > span").allInnerTexts(), ["UniFi", "Not answering", "Last answered", at])
        assert.equal(await card(page).locator("button, a").count(), 0, "no button, since Settings fixes nothing")
        await page.keyboard.press("Escape")
        await card(page).waitFor({ state: "detached" })
        assert.equal(slotCreates().length, 0, "no slot was created")
        daemon.set({ unifiAcceptedAt: null })
        await page.goto(daemon.url)
        const unanswered = page.locator("header").getByRole("button", { name: "UniFi: Not answering", exact: true })
        await unanswered.click()
        await until(async () => (await cardWords(page).catch(() => "")) === "UniFi Not answering", "UniFi unanswered since the daemon started: its card is the trouble alone")
      } finally {
        await close()
      }
    })
  }

  test("20. a card of one row holds its action on that line, as UniFi's; a card of several rows keeps its action under them", async () => {
    seedTroubled()
    const pasted = daemon.source("pasted")
    daemon.set({ unifiTrouble: "keyRefused", sources: new Map(daemon.sources().map((x) => [x.id, x.id === "pasted" ? { ...pasted, diagnostics: [{ entry: 2, code: "malformed_entry", field: "" }] } : x])) })
    const { page, close } = await open("sources/pasted", { width: 1280 })
    try {
      await page.locator("header").getByRole("button", { name: "UniFi: Key refused", exact: true }).click()
      const settings = card(page).getByRole("link", { name: "Settings" })
      await settings.waitFor()
      assert.equal(await cardWords(page), "UniFi Key refused Settings")
      assert.ok(await sameLine(card(page).getByText("Key refused", { exact: true }), settings), "Settings on the trouble's line")
      await page.keyboard.press("Escape")
      await card(page).waitFor({ state: "detached" })
      await page.getByRole("button", { name: "1 entry skipped. Entry 2: Malformed" }).click()
      const add = card(page).getByRole("button", { name: "Add", exact: true })
      await add.waitFor()
      const rows = await card(page).locator("[data-slot=row]").evaluateAll((all) => all.flatMap((r) => [...r.children].map((c) => c.getBoundingClientRect().bottom)))
      assert.ok((await add.boundingBox()).y >= Math.max(...rows), "Add server under the rows")
    } finally {
      await close()
    }
  })

  test("23. a card that holds an action is a dialog named by its trigger's label: UniFi's trouble and Skipped's", async () => {
    seedTroubled()
    const pasted = daemon.source("pasted")
    daemon.set({ unifiTrouble: "keyRefused", readFails: { "api/servers": 10 }, sources: new Map(daemon.sources().map((x) => [x.id, x.id === "pasted" ? { ...pasted, diagnostics: [{ entry: 2, code: "malformed_entry", field: "" }] } : x])) })
    const { page, close } = await open("sources/pasted", { width: 1280 })
    try {
      for (const name of ["UniFi: Key refused", "1 entry skipped. Entry 2: Malformed"]) {
        await page.getByRole("button", { name, exact: true }).click()
        await page.getByRole("dialog", { name, exact: true }).waitFor({ timeout: 2000 })
        await page.keyboard.press("Escape")
        await card(page).waitFor({ state: "detached" })
      }
    } finally {
      await close()
    }
  })

  test("23. in Chromium, an action card closed by Esc gives the focus back to its trigger only while nothing else has taken it: focus moved to Add connection stays there and Enter opens the menu", async () => {
    daemon.set({ unifiTrouble: "keyRefused" })
    const { page, close } = await open("", { width: 1280 })
    try {
      const mark = page.locator("header").getByRole("button", { name: "UniFi: Key refused", exact: true })
      const add = addConnection(page)
      await add.waitFor()
      const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName)
      await mark.click()
      await card(page).getByRole("link", { name: "Settings" }).waitFor()
      await page.keyboard.press("Escape")
      await card(page).waitFor({ state: "detached" })
      await until(async () => (await focused()) === "UniFi: Key refused", "nothing took the focus: it is back on the mark")
      await mark.click()
      await card(page).getByRole("link", { name: "Settings" }).waitFor()
      await card(page).evaluate((wrapper, box) => {
        const watch = new MutationObserver(() => { if (!wrapper.isConnected) { watch.disconnect(); box.focus() } })
        watch.observe(document.body, { childList: true, subtree: true })
      }, await add.elementHandle())
      await page.keyboard.press("Escape")
      await card(page).waitFor({ state: "detached" })
      await page.waitForTimeout(100)
      assert.ok(await add.evaluate((button) => button === document.activeElement), "focus stays on Add connection")
      await page.keyboard.press("Enter")
      await connectionKind(page, /VPN Client/).getByText("Replace API key").waitFor()
      assert.equal(slotCreates().length, 0, "and creates no slot")
    } finally {
      await close()
    }
  })

  test("17. the top bar says nothing of a WAN that is up, as of UniFi and the gateway beside it", async () => {
    daemon.set({ wan: "up" })
    const { page, close } = await open("")
    try {
      await page.locator("header").getByRole("button", { name: "Theme" }).waitFor()
      assert.equal(await page.locator("header").getByRole("button", { name: /^WAN/ }).count(), 0)
    } finally {
      await close()
    }
  })

  for (const [wan, words, said, colour, shown] of [["down", "WAN down", "Down", /text-destructive/, "WAN down"], ["unknown", "WAN unknown", "Unknown", /text-warning/, ""]]) {
    test(`17. the top bar shows ${words} as a bare mark${shown ? " with its words beside it" : " with no text"}, whose card says it`, async () => {
      daemon.set({ wan })
      const { page, close } = await open("")
      try {
        const icon = page.locator("header").getByRole("button", { name: words, exact: true })
        await icon.waitFor()
        assert.equal((await icon.innerText()).trim(), shown)
        assert.match(await icon.locator("svg").first().getAttribute("class"), colour)
        assert.match(await icon.locator("[data-slot=wan-cue] svg").getAttribute("class"), colour, "its cue says it by its shape too, in the same colour")
        assert.equal(await icon.getAttribute("data-variant"), null, "bare, as UniFi's mark beside it")
        await icon.hover()
        await until(async () => (await card(page).innerText().catch(() => "")).replace(/\s+/g, " ") === `WAN ${said}`, "its card, the page's Card, says it")
      } finally {
        await close()
      }
    })
  }

  test("17. a WAN mark that goes as the WAN comes back, with the keys and its card open, leaves the keys on the Language button beside it", async () => {
    daemon.set({ wan: "down" })
    const { page, close } = await open("")
    try {
      const header = page.locator("header")
      const icon = header.getByRole("button", { name: "WAN down", exact: true })
      await icon.focus()
      await until(async () => (await card(page).count()) === 1, "its card opens on the keys")
      daemon.set({ wan: "up" })
      /* Any change the feed carries reads the view again. */
      daemon.renameSlot("eu", daemon.slot("eu").name)
      await icon.waitFor({ state: "detached" })
      await until(() => page.evaluate(() => document.activeElement?.getAttribute("data-slot") === "locale-toggle"), "the keys on Language")
      assert.equal(await card(page).count(), 0, "its card went with it")
    } finally {
      await close()
    }
  })
})

/** The contrast of an element's words on the ground drawn under them, as WCAG has it: every ground from the page's down is painted in
 * turn on a canvas, as the screen composites them, and the words over that. */
const contrastOf = (locator) => locator.evaluate((el) => {
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
  const read = (colour) => {
    paint.fillStyle = colour
    paint.fillRect(0, 0, 1, 1)
    return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3)
  }
  const grounds = []
  for (let at = el; at; at = at.parentElement) grounds.unshift(getComputedStyle(at).backgroundColor)
  read("#fff")
  for (const ground of grounds) read(ground)
  const lum = (rgb) => {
    const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const ground = lum(read(grounds.at(-1)))
  const ink = lum(read(getComputedStyle(el).color))
  return (Math.max(ground, ink) + 0.05) / (Math.min(ground, ink) + 0.05)
})

/** A colour as drawn once its transitions have ended. */
const settled = (locator, property) => locator.evaluate(async (el, p) => {
  await Promise.allSettled(el.getAnimations().map((a) => a.finished))
  return getComputedStyle(el)[p]
}, property)

describe("the board at a glance", () => {
  const failEu = () => daemon.set({ slots: new Map([["eu", { ...daemon.slot("eu"), status: "failed", downReason: "confirmedDead", appliedServer: null, server: null }]]) })

  test("17. a failed slot's tile is red at its edge and in its ground, with Offline in the destructive red and its mark, no pill, whose words read 4.5:1 in either theme; a serving one has neither", async () => {
    for (const theme of ["light", "dark"]) {
      daemon.reset()
      const { page, close } = await open("", { theme, width: 1280 })
      try {
        const eu = tile(page, "EU")
        await eu.waitFor()
        assert.equal(await eu.locator("[data-slot=offline-badge]").count(), 0, `${theme}: a serving slot has no badge`)
        const rest = await eu.evaluate((el) => getComputedStyle(el).backgroundColor)
        failEu()
        await page.reload()
        const badge = eu.locator("[data-slot=offline-badge]")
        await badge.waitFor()
        assert.equal((await badge.innerText()).trim(), "Offline")
        assert.equal(await eu.locator("[data-slot=slot-line] [data-slot=offline-badge]").count(), 1, `${theme}: on the tile's last line, not its header`)
        assert.equal(await eu.getByText("Offline", { exact: true }).count(), 1, `${theme}: said once`)
        assert.equal(await badge.locator("svg").count(), 0, `${theme}: plain words without a redundant fault icon`)
        assert.deepEqual(await badge.evaluate((el) => [getComputedStyle(el).borderTopWidth, getComputedStyle(el).backgroundColor]), ["0px", "rgba(0, 0, 0, 0)"], `${theme}: plain words, no pill`)
        const ratio = await contrastOf(badge)
        assert.ok(ratio >= 4.5, `${theme}: its words read ${ratio.toFixed(2)}:1`)
        assert.equal(await eu.getAttribute("data-failed"), "true")
        assert.notEqual(await eu.evaluate((el) => getComputedStyle(el).backgroundColor), rest, `${theme}: the failed tile's ground is its own`)
        assert.match(await eu.evaluate((el) => getComputedStyle(el).boxShadow), /rgb|oklch|lab/, `${theme}: and its edge`)
      } finally {
        await close()
      }
    }
  })

  test("17. on a phone a failed slot is named above the board, in a red reading 6:1 in either theme, and its name's press brings its tile into view with the keys; the tiles keep their order", async () => {
    for (const theme of ["light", "dark"]) {
      daemon.reset()
      const second = { ...slotView("a-later", 1, { name: "Second", exit: { kind: "group", group: "all-aurora" } }), createdAt: new Date(Date.now() + 60_000).toISOString() }
      daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["a-later", second]]) })
      const { page, close } = await open("", { theme, width: 360, height: 400, touch: true })
      try {
        await tile(page, "Second").waitFor()
        const summary = page.locator("[data-slot=offline-summary]")
        assert.equal(await summary.count(), 0, `${theme}: nothing above the board while every slot serves`)
        const order = await boxes(page).evaluateAll((els) => els.map((el) => el.getAttribute("aria-label")))
        daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["a-later", { ...second, status: "failed", downReason: "confirmedDead", appliedServer: null, server: null }]]) })
        await page.reload()
        await summary.waitFor()
        assert.equal((await summary.innerText()).replace(/\s+/g, " ").trim(), "1 connection offline: Second", theme)
        assert.equal(await summary.locator("svg").count(), 1, `${theme}: with its mark`)
        const [s, grid] = [await summary.boundingBox(), await board(page).boundingBox()]
        assert.ok(s.y + s.height <= grid.y, `${theme}: above the board`)
        const ratio = await contrastOf(summary)
        assert.ok(ratio >= 6, `${theme}: its words read ${ratio.toFixed(2)}:1`)
        assert.deepEqual(await boxes(page).evaluateAll((els) => els.map((el) => el.getAttribute("aria-label"))), order, `${theme}: the tiles keep their order`)
        await summary.getByRole("button", { name: "Show Second" }).tap()
        await until(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Second"), `${theme}: its tile has the keys`)
        await until(() => tile(page, "Second").evaluate((el) => { const r = el.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight }), `${theme}: its tile in view`)
        assert.equal(await page.getByRole("button", { name: "Menu" }).locator("span.bg-destructive").count(), 1, `${theme}: the Menu's dot is red`)
      } finally {
        await close()
      }
    }
  })

  test("17. the summary follows the sidebar, not the page's width: none at 800 px where the sidebar stands beside a narrow board, one at 700 px where the sidebar is in the Menu", async () => {
    const down = { ...slotView("a-later", 1, { name: "Second", exit: { kind: "group", group: "all-aurora" } }), status: "failed", downReason: "confirmedDead", appliedServer: null, server: null }
    daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["a-later", down]]) })
    for (const [width, beside] of [[800, true], [700, false]]) {
      const { page, close } = await open("", { width, height: 600 })
      try {
        await tile(page, "Second").waitFor()
        assert.equal(await nav(page).isVisible(), beside, `${width}px: the sidebar ${beside ? "stands" : "is in the Menu"}`)
        assert.equal(await page.locator("[data-slot=offline-summary]").isVisible(), !beside, `${width}px: the fault is told once`)
      } finally {
        await close()
      }
    }
  })

  test("17. beside the list nothing stands above the board when a client goes down: Dashboard says how many under its name without auto-jumping to offline tiles", async () => {
    const second = { ...slotView("a-later", 1, { name: "Second", exit: { kind: "group", group: "all-aurora" } }), createdAt: new Date(Date.now() + 60_000).toISOString() }
    const ours = Array.from({ length: 6 }, (_, i) => [`f${i}`, { ...slotView(`f${i}`, 1, { name: `Filler ${i}`, exit: { kind: "block" } }), createdAt: new Date(Date.now() - (i + 1) * 60_000).toISOString() }])
    daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ...ours, ["a-later", second]]) })
    const { page, close } = await open("", { width: 1280, height: 400 })
    try {
      await tile(page, "Second").waitFor()
      const top = (await board(page).boundingBox()).y
      const dashboard = nav(page).getByRole("link", { name: /^Dashboard/ })
      assert.equal(await dashboard.locator("[data-slot=troubles]").count(), 0, "no trouble while every slot serves")
      daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ...ours, ["a-later", { ...second, status: "failed", downReason: "confirmedDead", appliedServer: null, server: null }]]) })
      daemon.renameSlot("eu", daemon.slot("eu").name)
      const trouble = dashboard.locator("[data-slot=troubles]")
      await until(async () => (await trouble.innerText().catch(() => "")).trim() === "1 offline", "Dashboard says how many are offline")
      assert.equal(await toneOf(trouble.getByText("1 offline", { exact: true })), "bad", "in red")
      assert.equal(await page.locator("[data-slot=offline-summary]").isVisible(), false, "no summary above the board")
      assert.equal((await board(page).boundingBox()).y, top, "the board did not move")
      await tile(page, "Second").locator("[data-slot=offline-badge]").waitFor()
      await dashboard.click()
      assert.notEqual(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Second", "clicking Dashboard does not auto-jump to offline tile")
    } finally {
      await close()
    }
  })

  test("17. a routed client with a route down but another carrying is degraded, amber under Dashboard and on the Menu's dot", async () => {
    const { lists, routes } = homeOf([rule("r1", { kind: "group", group: "all-aurora" }, { refs: [US] })])
    const tv = slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "sr-tv" } }, routes)
    const down = { ...tv, rules: tv.rules.map((r) => ({ ...r, status: "failed", downReason: "confirmedDead", server: null, appliedServer: null })) }
    daemon.set({ lists, routes, slots: new Map([["eu", daemon.slot("eu")], ["tv", down]]) })
    for (const width of [1280, 390]) {
      const { page, close } = await open("", { width })
      try {
        await tile(page, "Apple TV").waitFor()
        const routeState = tile(page, "Apple TV").locator("[data-slot=route-state]")
        assert.equal(await shownWords(routeState), "1 rule offline", "the fault names the rule rather than the entire connection")
        if (width === 1280) {
          const link = nav(page).getByRole("link", { name: /^Dashboard/ })
          assert.equal(await link.locator("[data-slot=troubles]").count(), 0, "amber degraded state stays calm without a sidebar subline")
          assert.equal(await link.locator("[data-slot=status-dot][data-tone=warn]").count(), 1, "Dashboard icon carries amber corner status dot")
        } else {
          const menu = page.getByRole("button", { name: "Menu" })
          await until(async () => (await menu.locator("span.bg-warning").count()) === 1, "the Menu's dot is amber")
          assert.equal(await page.locator("[data-slot=offline-summary]").count(), 0, "a degraded client is no offline one")
        }
      } finally {
        await close()
      }
    }
  })

  test("17. a timed switch's end carries a chevron after its time left, so it reads as the press it is", async () => {
    daemon.set({ slots: new Map([["eu", { ...daemon.slot("eu"), revert: { exit: { kind: "direct" }, at: new Date(Date.now() + 3 * 3600e3).toISOString() } }]]) })
    const { page, close } = await open("", { width: 1280 })
    try {
      const timer = tile(page, "EU").locator("[data-slot=timer-segment]")
      await timer.waitFor()
      assert.match((await timer.innerText()).trim(), /^\d+h left$/)
      const chevron = timer.locator("svg.lucide-chevron-down")
      assert.equal(await chevron.count(), 1)
      const [c, words] = [await chevron.boundingBox(), await timer.getByText(/left$/).boundingBox()]
      assert.ok(c.x >= words.x + words.width, "after the words")
      assert.deepEqual([c.width, c.height], [14, 14], "as large as every popover trigger's chevron")
    } finally {
      await close()
    }
  })

  test("17. on a 360 px phone no press on a tile's last line reaches over the Exit", async () => {
    const { page, close } = await open("", { width: 360, touch: true })
    try {
      const eu = tile(page, "EU")
      const line = eu.locator("[data-slot=slot-line]")
      await line.getByText(/ ms$/).waitFor()
      const exit = await eu.getByRole("combobox", { name: "Exit of EU" }).boundingBox()
      for (const press of [line, ...await line.locator("button, a").all()]) {
        const box = await press.boundingBox()
        assert.ok(box.y >= exit.y + exit.height, `${await press.getAttribute("aria-label")}: ${box.y - (exit.y + exit.height)} px off the Exit`)
      }
    } finally {
      await close()
    }
  })

  test("17. in both themes the creation menu is separate from a client managed by UniFi", async () => {
    for (const theme of ["light", "dark"]) {
      daemon.reset()
      daemon.set({ vpnClients: clients("Office WireGuard") })
      const { page, close } = await open("", { theme, width: 1280 })
      try {
        const office = tile(page, "Office WireGuard")
        await office.getByText("Managed in UniFi").waitFor()
        await addConnection(page).click()
        const menu = page.getByRole("menu")
        await menu.waitFor()
        assert.equal(await menu.getByRole("menuitem").count(), 5)
        await page.keyboard.press("Escape")
        await menu.waitFor({ state: "detached" })
        assert.equal(creates().length, 0)
        assert.equal(await office.getByRole("combobox").count(), 0)
      } finally {
        await close()
      }
    }
  })

  test("17. on a 360 px phone a short offline client's name above the board is a press of its own, and nothing scrolls sideways", async () => {
    const tv = { ...slotView("tv", 1, { name: "TV", exit: { kind: "group", group: "all-aurora" } }), createdAt: new Date(Date.now() + 60_000).toISOString(), status: "failed", downReason: "confirmedDead", appliedServer: null, server: null }
    daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["tv", tv]]) })
    const { page, close } = await open("", { width: 360, touch: true })
    try {
      const show = page.locator("[data-slot=offline-summary]").getByRole("button", { name: "Show TV" })
      await show.waitFor()
      assert.equal(await show.evaluate((el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }), true, "its middle takes its own press")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360, "nothing scrolls sideways")
    } finally {
      await close()
    }
  })

  test("17. on a 360 px phone a timed switch's end joins its Exit in one button group, as on a wide screen, and a route's line is as tall as a plain slot's", async () => {
    const { lists, routes } = homeOf([rule("r1", { kind: "group", group: "all-aurora" }, { refs: [US] })])
    const tv = { ...slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "sr-tv" } }, routes), createdAt: new Date(Date.now() + 60_000).toISOString() }
    const eu = { ...daemon.slot("eu"), revert: { exit: { kind: "direct" }, at: new Date(Date.now() + 3 * 3600e3).toISOString() } }
    daemon.set({ lists, routes, slots: new Map([["eu", eu], ["tv", tv]]) })
    const { page, close } = await open("", { width: 360, touch: true })
    try {
      const line = tile(page, "Apple TV").locator("[data-slot=route-state]")
      await line.waitFor()
      assert.equal(Math.round((await line.boundingBox()).height), 28, "the route's line, as tall as a pool's server line")
      assert.equal(Math.round((await tile(page, "EU").locator("[data-slot=slot-line]").boundingBox()).height), 28, "a plain slot's server line")
      const timer = tile(page, "EU").locator("[data-slot=timer-segment]")
      await timer.waitFor()
      const exit = tile(page, "EU").getByRole("combobox", { name: "Exit of EU" })
      const [t, x] = [await timer.boundingBox(), await exit.boundingBox()]
      assert.equal(Math.round(t.height), Math.round(x.height), "the end as tall as its Exit")
      assert.ok(Math.abs(t.x - (x.x + x.width)) < 1, "joined to the Exit")
      const [rename, del] = [await tile(page, "EU").getByRole("button", { name: "Rename EU" }).boundingBox(), await tile(page, "EU").getByRole("button", { name: "Delete EU" }).boundingBox()]
      assert.ok(del.x - (rename.x + rename.width) >= 4, "Rename and Delete apart")
    } finally {
      await close()
    }
  })

  test("17. while a slot's Exit pick is out its pencil dims as its Delete does", async () => {
    const { page, close } = await open("", { width: 1280 })
    try {
      const eu = tile(page, "EU")
      const pencil = eu.getByRole("button", { name: "Rename EU" })
      await pencil.waitFor()
      assert.equal(await settled(pencil, "opacity"), "1", "at rest")
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/eu", async (r) => { await held; await r.continue() }, { times: 1 })
      await eu.getByRole("combobox", { name: "Exit of EU" }).click()
      await page.locator("[data-radix-popper-content-wrapper]").locator('[data-value="direct"]').click()
      const del = eu.getByRole("button", { name: "Delete EU" })
      await until(() => del.isDisabled(), "Delete takes no press")
      assert.equal(await pencil.getAttribute("aria-disabled"), "true")
      assert.equal(await settled(pencil, "opacity"), await settled(del, "opacity"), "the pencil as dim as Delete")
      release()
    } finally {
      await close()
    }
  })
})

describe("the board's add box, a tile's rename and a tile on a phone", () => {
  test("17. the dashboard has one Add connection button distinct from the sidebar's Add", async () => {
    const { page, close } = await open("", { width: 1280 })
    try {
      await addConnection(page).waitFor()
      assert.equal(await addConnection(page).count(), 1)
      assert.equal(await nav(page).getByRole("button", { name: "Add", exact: true }).count(), 1, "the list's Add stays Add")
    } finally {
      await close()
    }
  })

  test("17. beside the sidebar Add connection shortens to Add, so it shares the line of all six tabs", async () => {
    seedDemo(daemon)
    const { page, close } = await open("", { width: 1024 })
    try {
      await addConnection(page).waitFor()
      const kinds = page.locator("[data-slot=kind-filter]")
      assert.deepEqual(await linesOf({ All: kinds.first(), "UniFi OS": kinds.last(), Add: addConnection(page) }), ["All · UniFi OS · Add"])
    } finally {
      await close()
    }
  })

  test("17. a blank rename's ✓ is disabled, and a press on it keeps the field open with the keys in it", async () => {
    for (const width of [1280, 360]) {
      daemon.reset()
      const { page, close } = await open("", { width, touch: width < 640 })
      try {
        const named = tile(page, "EU")
        await named.getByRole("button", { name: "Rename EU" }).click()
        const field = named.getByRole("textbox", { name: "Name of EU" })
        const save = named.getByRole("button", { name: "Save name" })
        await field.fill("")
        assert.equal(await save.isDisabled(), true, `${width} px: empty, the ✓ can't save`)
        const at = await save.boundingBox()
        await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2)
        assert.equal(await field.evaluate((el) => el === document.activeElement), true, `${width} px: the field keeps the keys`)
        assert.equal(await named.getByRole("alert").count(), 0)
        await field.fill("Europe")
        assert.equal(await save.isEnabled(), true, `${width} px: a name it takes, the ✓ saves`)
        await save.click()
        await tile(page, "Europe").waitFor()
      } finally {
        await close()
      }
    }
  })

  test("17. at 360 px no press of a tile overlaps the next: Rename and Delete, the header and the Exit, the Exit and the line under it", async () => {
    const { page, close } = await open("", { width: 360, touch: true })
    try {
      const eu = tile(page, "EU")
      await eu.getByRole("combobox", { name: "Exit of EU" }).waitFor()
      const gaps = await eu.evaluate((t) => {
        const box = (el) => el.getBoundingClientRect()
        const [rename, remove, exit] = ["button[aria-label='Rename EU']", "button[aria-label='Delete EU']", "[role=combobox][aria-label='Exit of EU']"].map((q) => box(t.querySelector(q)))
        const line = t.querySelector("[data-slot=slot-line]")
        const presses = [...line.querySelectorAll("button, a, [role=combobox]")].map(box)
        const under = Math.min(box(line).top, ...presses.map((b) => b.top))
        return { across: remove.left - rename.right, header: exit.top - Math.max(rename.bottom, remove.bottom), line: under - exit.bottom }
      })
      for (const [where, gap] of Object.entries(gaps)) assert.ok(gap >= 4, `${where}: ${gap} px`)
    } finally {
      await close()
    }
  })
})

describe("a routed tile's routes on the board", () => {
  /** Apple TV on the route Home: US streaming to All Aurora, Ads to Block, Everything else Direct. */
  const seedHome = () => {
    const home = homeOf([rule("r1", { kind: "group", group: "all-aurora" }, { refs: [US] }), rule("r2", { kind: "block" }, { refs: [ADS] })])
    daemon.set({ ...home, slots: new Map([["tv", slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "sr-tv" } }, home.routes)]]) })
  }
  const splitLine = (page) => tile(page, "Apple TV").locator("[data-slot=route-state]")
  const routes = (page) => page.locator("[data-slot=route-rows]")
  const routeRow = (page, name) => routes(page).locator("[data-slot=route-row]").filter({ hasText: name })

  test("17. The status line is one control ending in the chevron that opens every rule and Everything else with hover cards for matches and live servers, clickable pool Exits, and a keyboard-scrollable list", async () => {
    seedHome()
    const { page, close } = await open("")
    try {
      await splitLine(page).waitFor()
      assert.equal(await splitLine(page).evaluate((el) => el.tagName), "BUTTON", "the line is one button, not a link off the board")
      assert.equal(await splitLine(page).locator("svg.lucide-chevron-down").count(), 1, "ending in the chevron")
      await splitLine(page).click()
      await routes(page).waitFor()
      const rows = await routes(page).locator("[data-slot=route-row]").evaluateAll((all) => all.map((r) => r.textContent.replace(/\s+/g, " ").trim()))
      assert.deepEqual(rows, ["1US streamingAll Aurora15 ms", "2AdsBlock", "Everything elseDirect"], "every rule by its number, then Everything else, each with its Exit and, on a pool, its ping: Block and Direct say no more")
      assert.equal(await routeRow(page, "US streaming").locator("img").getAttribute("alt"), "Netherlands", "its flag in the row")
      /* Pool Exit is a clickable link, live server opens ServerFact on hover, and untruncated single-item rules stay plain text. */
      assert.equal(await routeRow(page, "US streaming").getByRole("link", { name: "All Aurora" }).count(), 1, "pool Exit is a link")
      const srv = routeRow(page, "US streaming").locator("[data-slot=route-server]")
      assert.match(await srv.getAttribute("aria-label"), /^Server: Amsterdam\. Ping 15/, "live server opens its ServerFact card")
      await srv.hover()
      await until(async () => (await page.locator("[role=tooltip]").innerText().catch(() => "")).includes("Amsterdam"), "hovering the live server shows its ServerFact card")
      await page.mouse.move(0, 0)
      await page.locator("[role=tooltip]").waitFor({ state: "detached" })
      assert.equal(await routeRow(page, "US streaming").getByRole("button", { name: "US streaming" }).count(), 0, "an untruncated single-item rule needs no redundant hover card")
      assert.equal(await routes(page).locator("svg.lucide-chevron-right").count(), 0, "no row has a chevron")
      assert.equal(await routes(page).getAttribute("tabindex"), "0", "the list takes the keys, so they scroll it")
      await page.keyboard.press("Escape")
      await routes(page).waitFor({ state: "detached" })
      await splitLine(page).focus()
      await page.keyboard.press("Enter")
      const headerLink = page.locator("[data-slot=popover-content]").getByRole("link", { name: "Home", exact: true })
      await headerLink.waitFor()
      await until(() => routes(page).evaluate((el) => el === document.activeElement), "opened by the keys, the list has them")
      assert.equal(await routes(page).evaluate((el) => el.matches(":focus-visible") && getComputedStyle(el).boxShadow !== "none"), true, "its ring shows where the keys are")
      await page.keyboard.press("Shift+Tab")
      await until(() => headerLink.evaluate((el) => el === document.activeElement), "Shift+Tab reaches the route header link")
      await routeRow(page, "US streaming").getByRole("link", { name: "All Aurora" }).click()
      await page.waitForURL(/\/groups\/all-aurora$/)
      await routes(page).waitFor({ state: "detached" })
      assert.equal(requests("POST", "api/groups/all-aurora/preferred/l-par").length, 0)
    } finally {
      await close()
    }
  })

  for (const [width, room] of [[1280, true], [900, false]]) test(`at ${width} px a rule's server card opens ${room ? "outside the routes' right edge" : "under its ping, right edges in line"}`, async () => {
    seedHome()
    const { page, close } = await open("", { width })
    try {
      await splitLine(page).click()
      const popover = page.locator("[data-slot=popover-content]")
      const shown = await hoverCard(page, routeRow(page, "US streaming").locator("[data-slot=route-server]"))
      const edges = await popover.boundingBox()
      if (room) assertRight(shown, edges.x + edges.width, "the server")
      else assertUnder(shown, "end", "the server")
    } finally { await close() }
  })

  test("17. a multi-item rule in RouteRows opens a Fact card listing every match, while a single-item rule stays plain", async () => {
    const home = homeOf([rule("r1", { kind: "group", group: "all-aurora" }, { refs: [US, ADS] }), rule("r2", { kind: "block" }, { refs: [ADS] })])
    daemon.set({ ...home, slots: new Map([["tv", slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "sr-tv" } }, home.routes)]]) })
    const { page, close } = await open("")
    try {
      await splitLine(page).click()
      await routes(page).waitFor()
      const multi = routeRow(page, "US streaming +1").getByRole("button", { name: /US streaming \+1/ })
      assert.equal(await multi.count(), 1, "multi-item rule opens a Fact card")
      await multi.hover()
      await until(async () => {
        const tip = await page.locator("[role=tooltip]").innerText().catch(() => "")
        return tip.includes("US streaming") && tip.includes("Ads")
      }, "hovering multi-item summary lists all matches")
      assert.equal(await routeRow(page, "Ads").getByRole("button", { name: "Ads" }).count(), 0, "untruncated single-item rule has no redundant hover card")
    } finally {
      await close()
    }
  })

  test("17. a routed slot waiting for its handshake keeps its rule count inline (Checking -> Connecting -> Not connected -> else Direct) and never shows a green dot while disconnected", async () => {
    const home = homeOf([rule("r1", { kind: "group", group: "all-aurora" }, { refs: [US] }), rule("r2", { kind: "block" }, { refs: [ADS] })])
    const base = slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "sr-tv" } }, home.routes)
    const unest = { ...base.runtime, networkEstablished: false }
    const checkingRules = base.rules.map((r, i) => (i === 0 ? { ...r, status: "checking", server: null, appliedServer: null } : r))
    daemon.set({ ...home, slots: new Map([["tv", { ...base, createdAt: new Date(Date.now() - 3_600_000).toISOString(), rules: checkingRules, runtime: unest }]]) })
    const { page, close } = await open("", { clock: true })
    try {
      const box = tile(page, "Apple TV")
      await box.locator("[data-slot=route-state]").waitFor()
      await until(async () => (await shownWords(splitLine(page))) === "2 rules Checking…", "rules checking stays inline")
      daemon.changeSlot("tv", { rules: base.rules, runtime: unest })
      await until(async () => (await shownWords(splitLine(page))) === "2 rules Connecting…", "transitions cleanly to inline Connecting… without skeleton regression")
      assert.equal(await box.locator("[data-slot=pending-value]").count(), 0, "no skeleton bar on routed tile")
      await box.getByRole("img", { name: "Connecting" }).waitFor()
      await page.clock.fastForward(15_500)
      await until(async () => (await shownWords(splitLine(page))) === "2 rules Not connected", "after 15s grace shows inline Not connected")
      assert.equal(await toneOf(splitLine(page).getByText("Not connected", { exact: true })), "warn")
      await box.getByRole("img", { name: "Not connected" }).waitFor()
      await splitLine(page).click()
      await routes(page).waitFor()
      await page.keyboard.press("Escape")
      await routes(page).waitFor({ state: "detached" })
      daemon.changeSlot("tv", { runtime: { ...unest, networkEstablished: true } })
      await until(async () => (await shownWords(splitLine(page))) === "2 rules · else Direct", "handshake settles to healthy summary")
      await box.getByRole("img", { name: /^Serving/ }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. a long route's routes scroll by the keys within their height", async () => {
    const home = homeOf(Array.from({ length: 32 }, (_, i) => rule(`r${i + 1}`, { kind: "block" }, { refs: [i % 2 ? US : ADS] })))
    daemon.set({ ...home, slots: new Map([["tv", slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "sr-tv" } }, home.routes)]]) })
    const { page, close } = await open("")
    try {
      await splitLine(page).click()
      await routes(page).waitFor()
      await routes(page).focus()
      assert.equal(await routes(page).evaluate((el) => el.scrollTop), 0)
      // End during Chromium's animated PageDown can be swallowed by the first scroll.
      await routes(page).evaluate((el) => {
        el.addEventListener("scrollend", () => { el.dataset.pageDown = "done" }, { once: true })
      })
      await page.keyboard.press("PageDown")
      await until(() => routes(page).evaluate((el) => el.scrollTop > 0 && el.dataset.pageDown === "done"), "PageDown scrolls the routes")
      await page.keyboard.press("End")
      await until(() => routes(page).evaluate((el) => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) < 2), "End reaches Everything else")
    } finally {
      await close()
    }
  })

  test("17. the route's header links directly to its page, with no separate Edit route footer", async () => {
    seedHome()
    const { page, close } = await open("")
    try {
      await splitLine(page).click()
      await routes(page).waitFor()
      assert.equal(await page.getByRole("link", { name: "Edit route" }).count(), 0, "no redundant Edit route footer")
      await page.locator("[data-slot=popover-content]").getByRole("link", { name: "Home", exact: true }).click()
      await page.waitForURL(/\/routes\/sr-tv$/)
      await routes(page).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("truncated client names, Exit values and sidebar labels carry title tooltips with their full text", async () => {
    const longSlot = "Living Room Streaming & Media Center Extra Long Name"
    const longGroup = "European Low Latency Residential Exit Pool Extra Long"
    daemon.set({
      groups: new Map([["all-aurora", { ...daemon.group("all-aurora"), name: longGroup }]]),
      slots: new Map([["eu", { ...daemon.slot("eu"), name: longSlot }]]),
    })
    const { page, close } = await open("", { width: 1280 })
    try {
      await tile(page, longSlot).waitFor()
      assert.equal(await tile(page, longSlot).locator(`[title="${longSlot}"]`).count(), 1, "slot heading carries full-name title")
      assert.equal(await page.getByRole("combobox", { name: `Exit of ${longSlot}` }).locator(`[title="${longGroup}"]`).count(), 1, "Exit trigger carries full-name title")
      assert.equal(await page.getByRole("navigation", { name: "Main" }).locator(`[title="${longGroup}"]`).count(), 1, "sidebar label carries full-name title")
    } finally {
      await close()
    }
  })

  test("unsupported console capabilities disable Network, VPN Client (before Add API key), and UniFi OS while keeping Proxy and Port forward open", async () => {
    daemon.set({ unifiTrouble: "noKey" })
    daemon.setGateway({ capabilities: LOST })
    const { page, close } = await open("", { width: 1280 })
    try {
      await addConnection(page).click()
      for (const kind of [/^Network$/, /^VPN Client$/, /^UniFi OS$/]) {
        const item = connectionKind(page, kind)
        assert.equal(await item.isDisabled(), true, `${kind}: disabled when unsupported`)
        await item.getByText("Not supported", { exact: true }).waitFor()
      }
      assert.equal(await connectionKind(page, /^VPN Client$/).getByText("Add API key").count(), 0, "unsupported wins over missing API key")
      assert.equal(await connectionKind(page, /^Proxy$/).isEnabled(), true)
      assert.equal(await connectionKind(page, /^Port forward$/).isEnabled(), true)

      const unsure = { supported: false, indeterminate: true, missing: ["modprobe: timed out"] }
      daemon.setCapabilities({ network: unsure, vpnClient: unsure, gateway: unsure })
      for (const kind of [/^Network$/, /^VPN Client$/, /^UniFi OS$/]) await until(() => connectionKind(page, kind).isEnabled(), `${kind}: a probe that couldn't tell disables nothing`)
      await connectionKind(page, /^VPN Client$/).getByText("Add API key").waitFor()
    } finally {
      await close()
    }
  })

  test("with no LAN network, Network, Proxy and Port forward are disabled and say so", async () => {
    daemon.setGateway({ interfaces: [] })
    const { page, close } = await open("", { width: 1280 })
    try {
      await addConnection(page).click()
      for (const kind of [/^Network$/, /^Proxy$/, /^Port forward$/]) {
        const item = connectionKind(page, kind)
        await item.getByText("No networks", { exact: true }).waitFor()
        assert.equal(await item.isDisabled(), true, `${kind}: disabled`)
      }
      for (const kind of [/^VPN Client$/, /^UniFi OS$/]) assert.equal(await connectionKind(page, kind).isEnabled(), true, `${kind}: needs no network`)
    } finally {
      await close()
    }
  })

  test("a connection the core can't run is red and says why, never switching for ever, and its Exit can still be picked", async () => {
    const unrun = (slot, errorCode) => [slot.id, { ...slot, appliedServer: null,
      runtime: { ...slot.runtime, phase: "closed", applied: { kind: "down", reason: "unselected" }, networkEstablished: false, errorCode } }]
    const lan = (id, name, ingress) => slotView(id, 1, { name, exit: { kind: "group", group: "all-aurora" }, ingress: { interfaces: [BR0.name], allow: [], ...ingress } })
    daemon.set({ slots: new Map([
      unrun(daemon.slot("eu"), "ruleset_unwritten"),
      unrun(lan("lan", "Home LAN", { kind: "smartDns" }), "slot_refused"),
      unrun(lan("px", "Proxy", { kind: "proxy", port: 1080, username: "", udp: false }), "slot_refused"),
    ]) })
    for (const [locale, refused, unwritten, offline] of [["en-US", "Couldn’t be applied", "Couldn’t load a ruleset", "3 offline"], ["ru-RU", "Не удалось применить", "Не удалось загрузить список правил", "3 не в сети"]]) {
      const { page, close } = await open("", { width: 1280, locale })
      try {
        for (const [name, words] of [["EU", unwritten], ["Home LAN", refused], ["Proxy", refused]]) {
          const box = page.locator("[data-slot=main]").getByRole("group", { name, exact: true })
          await box.locator("[data-slot=slot-line]").getByText(words, { exact: true }).waitFor()
          assert.equal(await box.getAttribute("data-failed"), "true", `${name}: red`)
          assert.match(await dot(box, words).getAttribute("class"), /bg-destructive/, `${name}: its dot says it`)
          assert.equal(await box.getByRole("combobox").isEnabled(), true, `${name}: another Exit may hold`)
        }
        await page.getByRole("navigation").getByText(offline, { exact: true }).waitFor()
        /* The words wrap beside Settings where a tile is too narrow for them. */
        await page.setViewportSize({ width: 320, height: 900 })
        const lines = page.locator("[data-slot=slot-line]")
        await until(() => lines.evaluateAll((all) => all.length === 3 && all.every((line) => line.getBoundingClientRect().right <= innerWidth)), "the tiles take the phone's width")
        assert.deepEqual(await lines.evaluateAll((all) => all.flatMap((line) => [line, ...line.querySelectorAll("span")]).filter((el) => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1).map((el) => el.textContent)), [], `${locale}: nothing cut`)
      } finally {
        await close()
      }
    }
  })

  test("a saved slot the console can't run is red and says what is missing, its Exit and settings held, and can still be renamed, deleted or turned off", async () => {
    const pool = { kind: "group", group: "all-aurora" }
    // The summary breaks equal creation times by ID. Keep the rows on the same millisecond.
    const { createdAt } = daemon.slot("eu")
    daemon.set({ slots: new Map([
      ["eu", daemon.slot("eu")],
      ["lan", { ...slotView("lan", 1, { name: "Home LAN", exit: pool }), createdAt, unifi: undefined, ingress: { kind: "smartDns", interfaces: [BR0.name], allow: [] } }],
    ]) })
    daemon.setGateway({ capabilities: LOST, row: gatewayRow(1, { kind: "server", server: "gone" }, undefined, { createdAt, status: "failed", downReason: "noUsableServer" }) })
    for (const width of [1280, 390]) {
      const { page, close } = await open("", { width })
      try {
        for (const [name, words] of [["EU", "Not supported · missing wireguard"], ["Home LAN", "Not supported · missing xt_TPROXY"], ["UniFi OS", "Not supported · missing xt_owner"]]) {
          const box = tile(page, name)
          await box.getByText(words, { exact: true }).waitFor()
          assert.equal(await box.getAttribute("data-failed"), "true", `${name}: red`)
          assert.equal(await box.getAttribute("data-warns"), null, `${name}: not amber`)
          assert.match(await dot(box, "Not supported").getAttribute("class"), /bg-destructive/)
          assert.equal(await box.getByRole("combobox", { name: `Exit of ${name}` }).isDisabled(), true, `${name}: its Exit is held`)
          assert.doesNotMatch(await box.innerText(), /Offline|No server|Waiting|direct via WAN|Not connected/, name)
        }
        assert.equal(await tile(page, "Home LAN").locator("[data-slot=smartdns-settings]").isDisabled(), true)
        assert.equal(await tile(page, "UniFi OS").getByRole("button", { name: /settings/i }).isDisabled(), true)
        const summary = page.locator("[data-slot=offline-summary]")
        if (width < 768) {
          assert.equal((await summary.innerText()).replace(/\s+/g, " ").replaceAll(" ,", ","), "3 connections not supported: EU, UniFi OS, Home LAN")
          await summary.getByRole("button", { name: "Show UniFi OS" }).click()
          await until(() => page.evaluate(() => document.activeElement?.getAttribute("data-tile") === "gateway"), "the summary brings the tile into view")
        } else {
          await nav(page).getByText("3 not supported", { exact: true }).waitFor()
        }
      } finally {
        await close()
      }
    }
    const { page, close } = await open("", { width: 1280 })
    try {
      for (const [id, from, to] of [["eu", "EU", "Old EU"], ["lan", "Home LAN", "Old LAN"]]) {
        await tile(page, from).getByRole("button", { name: `Rename ${from}` }).click()
        await page.keyboard.press("ControlOrMeta+A")
        await page.keyboard.type(to)
        await page.keyboard.press("Enter")
        await until(() => daemon.slot(id)?.name === to, `${from} is renamed`)
        await tile(page, to).getByRole("button", { name: `Delete ${to}` }).click()
        await asking(page).getByRole("button", { name: "Delete", exact: true }).click()
        await tile(page, to).waitFor({ state: "detached" })
        assert.equal(daemon.slot(id), undefined)
      }
      await tile(page, "UniFi OS").getByRole("button", { name: "Turn off" }).click()
      await asking(page).getByRole("button", { name: "Turn off" }).click()
      await tile(page, "UniFi OS").waitFor({ state: "detached" })
      assert.equal(daemon.gateway().row, null)
    } finally {
      await close()
    }
  })

  test("each demo console shows only connections its host can run and at most 8 VPN Clients", async () => {
    const NONE = { "no-wireguard": ["VPN Client"], "no-ipset": ["Network"], "listeners-only": ["Network", "VPN Client", "UniFi OS"] }
    const CASES = [
      ...DEMO_CONSOLES.map(({ id }) => ({ id, setup: "configured" })),
      ...["no-key", "fresh"].flatMap((setup) => ["linux-54", "linux-68", "no-ipset", "listeners-only"].map((id) => ({ id, setup }))),
    ]
    for (const { id, setup } of CASES) {
      const name = `${id} + ${setup}`
      const keyed = setup === "configured"
      seedDemo(daemon, { console: id, setup })
      const { capabilities, ipv6Nat = true } = DEMO_CONSOLES.find((c) => c.id === id)
      const runs = (feature) => capabilities[feature]?.supported !== false
      const { page, close } = await open("", { width: 1280 })
      try {
        const state = await (await fetch(daemon.url + "api/state")).json()
        assert.equal(state.unifiTrouble, keyed ? null : "noKey", name)
        assert.equal(state.unifi.acceptedAt === null, !keyed, name)
        assert.equal(state.vpnClients.known, keyed, name)
        assert.equal(state.host.capabilities.kernel, capabilities.kernel, name)
        if (setup === "fresh") {
          const onboarding = page.locator("[data-slot=onboarding]")
          await onboarding.waitFor()
          assert.equal(await onboarding.getByRole("listitem").count(), 2, name)
          assert.equal(await onboarding.locator("[data-done]").count(), 0, name)
          await onboarding.getByRole("button", { name: "Add source" }).waitFor()
          assert.equal(daemon.gateway().row, null, name)
          for (const rows of [daemon.sources(), daemon.catalogue(), daemon.groups(), daemon.routes(), daemon.lists(), daemon.slots()]) assert.deepEqual(rows, [], name)
        } else {
          await tile(page, "Laptop proxy").waitFor()
          await tile(page, "NAS SSH").waitFor()
          const clients = await page.locator("[data-ingress=vpnClient]").count()
          assert.equal(clients <= 8, true, name)
          assert.equal(await tile(page, "Office WireGuard").count(), runs("vpnClient") && keyed ? 1 : 0, `${name}: Office WireGuard`)
          assert.equal(await tile(page, "Apple TV").count(), runs("vpnClient") && keyed ? 1 : 0, `${name}: Apple TV`)
          assert.equal(await tile(page, "Home LAN").count(), runs("network") ? 1 : 0, `${name}: Home LAN`)
          assert.equal(await tile(page, "UniFi OS").count(), runs("gateway") ? 1 : 0, `${name}: UniFi OS`)
          assert.equal(await board(page).getByText(/^Not supported/).count(), 0, `${name}: saved connections it can't run`)
          if (!ipv6Nat) await tile(page, "Home LAN").locator("[data-slot=smartdns-warning][data-warning=ipv6Nat]").waitFor()
          if (!keyed) {
            assert.equal(await page.locator("header [data-slot=unifi-cue]").count(), 0, name)
            assert.equal(clients, 0, name)
          }
        }
        if (id === "linux-54" && setup === "no-key") {
          assert.equal(await boxes(page).first().getAttribute("data-ingress"), "smartDns")
          await tile(page, "Home LAN").locator("[data-slot=smartdns-settings]").click()
          const dialog = page.getByRole("dialog", { name: "Settings of Home LAN" })
          const before = await chips(dialog).allInnerTexts()
          await allowBox(dialog).click()
          await opened(page).getByPlaceholder("IP or range like 60-80", { exact: true }).waitFor()
          assert.equal(await opened(page).locator("[cmdk-item]:not([data-value=whole], [data-value=rest], [aria-disabled=true])").count(), 0)
          assert.equal(requests("GET", "api/unifi/clients").length, 0)
          await closePicker(page)
          assert.deepEqual(await chips(dialog).allInnerTexts(), before)
          await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
          await dialog.waitFor({ state: "detached" })
        }
        await addConnection(page).click()
        await connectionKind(page, /^Proxy$/).waitFor()
        for (const kind of ["Network", "VPN Client", "UniFi OS"]) {
          assert.equal(await connectionKind(page, new RegExp(`^${kind}$`)).getByText("Not supported", { exact: true }).count(), NONE[id]?.includes(kind) ? 1 : 0, `${name}: ${kind}`)
        }
      } finally {
        await close()
      }
    }
  })
})
