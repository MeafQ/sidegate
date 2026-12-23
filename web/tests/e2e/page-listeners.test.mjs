// LAN proxies and forwards on the shared board are counted apart from VPN Clients, checked as the
// daemon checks them, and edited without their password.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { BR0, gatewayRow, slotView } from "./fake-daemon.mjs"
import { BASE, addConnection, board, cardWords, chooseConnection, connectionKind, daemon, manyServers, newSlot, open as openPage, opened, plusKeeps, pressOver, requests, servePage, tile, until } from "./page-harness.mjs"
import { addAllow, allowBox, chips, networkPicker, pasteAllow } from "./allow-field.mjs"

servePage()

/** Every check reads the page's English words. */
const open = (path) => openPage(path, { locale: "en-US" })

const LAN = { interfaces: [BR0.name] }
const PROXY = { kind: "proxy", ...LAN, port: 1080, allow: [], username: "family", udp: true }
const FORWARD = { kind: "forward", ...LAN, port: 2222, allow: ["192.168.1.0/25"], target: "192.168.1.20", targetPort: 22, network: "tcp" }
/** A proxy with a user and a forward to a NAS's SSH, beside EU, the proxy's password stored as the fake keeps it. */
const seedListeners = () => {
  const at = (i) => new Date(Date.now() + i * 1000).toISOString()
  const listener = (id, name, ingress, i) => [id, { ...slotView(id, 1, { name, exit: { kind: "direct" }, ingress }), createdAt: at(i) }]
  daemon.set({ slots: new Map([["eu", daemon.slot("eu")], listener("socks", "Laptop proxy", PROXY, 1), listener("nas", "NAS SSH", FORWARD, 2)]), passwords: new Map([["socks", "s3cret"]]) })
}

/** A second address on br0, and a guest bridge. */
const BR0_2 = { name: BR0.name, address: "192.168.2.1", prefix: "192.168.2.0/24", ipv6: false }
const BR10 = { name: "br10", address: "10.10.0.1", prefix: "10.10.0.0/24", ipv6: false }
const settingsOf = async (page, name) => {
  await tile(page, name).locator("[data-slot=listener-settings]").click()
  const dialog = page.getByRole("dialog", { name: `Settings of ${name}`, includeHidden: true })
  await dialog.waitFor()
  return dialog
}
const words = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim()
const networksOf = (dialog) => dialog.getByRole("combobox", { name: /^(Networks|Сети)$/, includeHidden: true })
/** What the open list of networks offers, row by row. */
const options = async (page) => (await page.getByRole("option").allInnerTexts()).map((o) => o.replace(/\s+/g, " ").trim())
const addressesOf = (page) => page.locator("[data-slot=popover-content][data-state=open]")
/** The addresses an open list of them can copy. */
const copies = (page) => page.locator("[data-slot=listener-address] bdi").allInnerTexts()
const edits = (id) => requests("PUT", `api/slots/${id}`)
const creates = () => daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(`${BASE}api/slots/`) && r.ifNoneMatch === "*")

describe("LAN listeners", () => {
  for (const touch of [false, true]) test(`the clients box's + stays where it is as the first chip lands and the last one goes, ${touch ? "touch" : "mouse"}`, async () => {
    seedListeners()
    const { page, close } = await openPage("", { locale: "en-US", width: touch ? 390 : 1280, touch })
    try {
      const dialog = await settingsOf(page, "Laptop proxy")
      await plusKeeps(dialog.locator("[data-slot=allow-box]"), {
        "a chip": () => addAllow(page, dialog, "192.168.1.20"),
        "the last one gone": () => chips(dialog).locator("[data-part=remove-match]").click(),
      })
    } finally { await close() }
  })

  test("a single row aligns tiles across connection kinds", async () => {
    seedListeners()
    const { page, close } = await open("")
    try {
      const client = tile(page, "EU")
      const proxy = tile(page, "Laptop proxy")
      await proxy.waitFor()
      await page.evaluate(() => document.fonts.ready)
      const a = await client.boundingBox()
      const b = await proxy.boundingBox()
      const forward = await tile(page, "NAS SSH").boundingBox()
      assert.equal(a.y, b.y)
      assert.equal(b.y, forward.y)
      assert.ok(a.x < b.x && b.x < forward.x)
      assert.equal(await board(page).locator(":scope > li").count(), 3, "one flat list")
      for (const box of [proxy, tile(page, "NAS SSH")]) {
        const address = await box.locator("[data-slot=listener-endpoint]").boundingBox()
        const exit = await box.getByRole("combobox").boundingBox()
        assert.ok(address.y + address.height <= exit.y, "the address comes before the exit")
      }
      assert.ok(Math.abs(a.height - b.height) <= 1, `client ${a.height}px, proxy ${b.height}px`)
      assert.ok(Math.abs(b.height - forward.height) <= 1, `proxy ${b.height}px, forward ${forward.height}px`)
    } finally { await close() }
  })

  test("the board fills equal-width tracks in Add menu order at every width", async () => {
    seedListeners()
    const exit = { kind: "direct" }
    daemon.setGateway({ row: gatewayRow(1, exit, undefined, { name: "UniFi OS" }) })
    const slots = new Map(daemon.slots().map((s) => [s.id, s]))
    const tv = slotView("tv", 1, { name: "TV", exit })
    slots.set("tv", tv)
    daemon.set({ slots })
    const { page, close } = await openPage("", { width: 1280 })
    try {
      await tile(page, "UniFi OS").waitFor()
      await page.getByRole("button", { name: "UniFi OS", exact: true }).waitFor()
      await page.getByRole("button", { name: "VPN Clients 2", exact: true }).waitFor()
      const rows = () => board(page).locator(":scope > li > [role=group]").evaluateAll((tiles) => {
        const lines = new Map()
        for (const tile of tiles) {
          const { top, left, width } = tile.getBoundingClientRect()
          if (!lines.has(top)) lines.set(top, [])
          lines.get(top).push({ name: tile.getAttribute("aria-label"), left, width })
        }
        return [...lines.values()]
      })
      const check = async (width, expected) => {
        await page.setViewportSize({ width, height: 900 })
        await until(async () => JSON.stringify((await rows()).map((row) => row.map((tile) => tile.name))) === JSON.stringify(expected), `category order at ${width}px`)
        for (const line of await rows()) {
          for (const [i, box] of line.entries()) {
            assert.ok(Math.abs(box.width - line[0].width) < 1)
            if (i) assert.ok(line[i - 1].left + line[i - 1].width < box.left)
            assert.ok(box.left + box.width <= width)
          }
        }
      }
      const first = ["EU", "TV", "Laptop proxy"]
      const last = ["NAS SSH", "UniFi OS"]
      await check(1280, [first, last])
      await check(960, [["EU", "TV"], ["Laptop proxy", "NAS SSH"], ["UniFi OS"]])
      await check(390, [...first, ...last].map((name) => [name]))
      await check(1280, [first, last])
      slots.delete("tv")
      await page.reload()
      await check(1280, [["EU", "Laptop proxy", "NAS SSH"], ["UniFi OS"]])
      await check(1440, [["EU", "Laptop proxy", ...last]])
      slots.set("tv", tv)
      slots.set("work", slotView("work", 1, { name: "Work", exit }))
      await page.reload()
      await check(1280, [["EU", "TV", "Work"], ["Laptop proxy", ...last]])
    } finally { await close() }
  })

  test("the outage shortcut names a connection, jumps to the affected proxy and stays usable during recovery", async () => {
    seedListeners()
    const proxy = daemon.slot("socks")
    daemon.changeSlot("socks", { runtime: { ...proxy.runtime, errorCode: "port_busy" } })
    const { page, close } = await openPage("", { width: 390, height: 844, touch: true })
    try {
      await page.getByRole("button", { name: "Port forwards 1" }).tap()
      assert.equal(await tile(page, "Laptop proxy").count(), 0)
      const summary = page.locator("[data-slot=offline-summary]")
      assert.match(await summary.innerText(), /1 connection offline/)
      await summary.getByRole("button", { name: "Show Laptop proxy" }).tap()
      const proxyTile = tile(page, "Laptop proxy")
      await until(() => proxyTile.evaluate((card) => card.contains(document.activeElement)), "the shortcut brings the proxy into focus")
      const remove = await proxyTile.getByRole("button", { name: /^Delete/ }).boundingBox()
      const copy = await proxyTile.getByRole("button", { name: /^Copy/ }).boundingBox()
      assert.ok(Math.abs(copy.y + copy.height / 2 - (remove.y + remove.height / 2)) >= 44 ||
        Math.abs(copy.x + copy.width / 2 - (remove.x + remove.width / 2)) >= 44, "Delete and Copy touch areas are separate")
      await proxyTile.locator("[data-slot=listener-settings]").focus()
      daemon.changeSlot("socks", { runtime: proxy.runtime })
      await summary.waitFor({ state: "hidden" })
      assert.ok(await proxyTile.locator("[data-slot=listener-settings]").evaluate((el) => document.activeElement === el))
      await tile(page, "NAS SSH").waitFor()
    } finally { await close() }
  })

  test("a new VPN client joins the existing connections without hiding a listener", async () => {
    seedListeners()
    const { page, close } = await open("")
    try {
      await page.getByRole("button", { name: "Proxies 1" }).click()
      await chooseConnection(page, "VPN Client")
      const draft = newSlot(page)
      await draft.getByRole("textbox", { name: "Name" }).fill("Laptop")
      await draft.getByRole("button", { name: "Create" }).click()
      await tile(page, "Laptop").waitFor()
      await tile(page, "NAS SSH").waitFor()
      await page.getByRole("button", { name: "All 4", pressed: true }).waitFor()
    } finally { await close() }
  })

  test("the full listening address copies on tap or Enter and the arrow stays at the tile's midpoint", async () => {
    for (const [width, engine] of [[1280, "chromium"], [320, "chromium"], [320, "webkit"]]) {
      seedListeners()
      const { page, close } = await openPage("", { width, engine, height: 850, touch: width === 320, locale: "en-US" })
      try {
        const nas = tile(page, "NAS SSH")
        const row = nas.locator("[data-slot=listener-endpoint]")
        const full = BR0.address + ":2222"
        const listen = row.getByRole("button", { name: "Copy " + full })
        await listen.waitFor()
        await page.evaluate(() => document.fonts.ready)
        assert.equal(await listen.innerText(), full)
        assert.equal(await listen.locator("[data-slot=dotted]").count(), 0, "copying an address doesn't open a details card")
        const target = row.locator("[data-slot=listener-target]")
        assert.equal(await target.textContent(), "192.168.1.20:22")
        assert.equal(await row.getByRole("button").count(), 2, "the whole address is one button, and its destination the other")
        const arrow = row.locator("[data-slot=listener-arrow]")
        const [box, tip, left, right] = await Promise.all([nas, arrow, listen, target].map((el) => el.boundingBox()))
        assert.ok(Math.abs(box.x + box.width / 2 - tip.x - tip.width / 2) < 0.6)
        assert.ok(left.x + left.width <= tip.x && tip.x + tip.width <= right.x)
        assert.ok(Math.abs(left.y + left.height / 2 - right.y - right.height / 2) < 1)
        assert.ok(await shows(listen, await nas.elementHandle()))
        await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.copied = text } } }))
        if (width === 320) await listen.tap()
        else await listen.press("Enter")
        await row.getByRole("status").filter({ hasText: "Copied" }).waitFor({ state: "attached" })
        assert.equal(await page.evaluate(() => window.copied), full)
        assert.equal((await arrow.boundingBox()).x, tip.x, "copy feedback leaves the arrow in place")
      } finally { await close() }
    }
  })

  test("full IPv4 pairs fit on one line and an uneven pair can borrow room across the midpoint", async () => {
    for (const engine of ["chromium", "webkit"]) {
      seedListeners()
      const { page, close } = await openPage("", { engine, width: 320, height: 850, touch: true })
      try {
        const nas = tile(page, "NAS SSH")
        const listen = nas.getByRole("button", { name: /^Copy/ })
        const target = nas.locator("[data-slot=listener-target]")
        const arrow = nas.locator("[data-slot=listener-arrow]")
        await listen.waitFor()
        await page.evaluate(() => document.fonts.ready)
        for (const [address, port, host, targetPort] of [
          ["192.168.200.170", 65535, "192.168.200.254", 65534],
          ["204.244.244.244", 44444, "204.244.244.244", 44445],
          ["10.0.0.1", 2222, "204.244.244.244", 44443],
          ["192.168.244.244", 44444, "10.0.0.1", 443],
        ]) {
          daemon.changeHost({ interfaces: [{ ...BR0, address }] })
          daemon.changeSlot("nas", { ingress: { ...FORWARD, port, target: host, targetPort } })
          await until(async () => await target.textContent() === host + ":" + targetPort, "the new mapping is shown")
          await until(async () => await listen.innerText() === address + ":" + port, "and the bridge's new address")
          for (const width of [320, 390]) {
            await page.setViewportSize({ width, height: 850 })
            // Let the browser deliver the row's resize before reading its type and position.
            await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
            const [box, left, tip, right] = await Promise.all([nas, listen, arrow, target].map((el) => el.boundingBox()))
            assert.ok(box.x <= left.x && left.x + left.width <= tip.x + 2 && tip.x + tip.width <= right.x + 2 && right.x + right.width <= box.x + box.width + 0.5)
            assert.ok(await shows(target.locator(":scope > :first-child"), await nas.elementHandle()), "the complete IPv4 target fits")
            if (port === 65535) {
              const sizes = await Promise.all([listen.getByText(address + ":" + port, { exact: true }), target, nas].map(
                (node) => node.evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
              ))
              assert.equal(sizes[0], sizes[1], "both addresses use the same type size")
              assert.ok(sizes[0] >= 12, "these digits fit at the regular small size even on a 320px phone")
              if (width === 390) assert.equal(sizes[0], sizes[2], "resizing restores the tile's normal type size")
            }
            for (const side of [listen, target]) {
              const lines = await side.evaluate((el) => {
                const range = document.createRange()
                range.selectNodeContents(el)
                return range.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)
              })
              assert.ok(lines < 1.5, `${engine} at ${width}px: ${await side.innerText()} stays on one line`)
            }
            if (width === 320 && address === "10.0.0.1") assert.ok(tip.x + tip.width / 2 < box.x + box.width / 2)
          }
        }
      } finally { await close() }
    }
  })

  test("the copy area extends past the address and the complete Russian confirmation fits without moving the target", async () => {
    for (const width of [320, 1280]) {
      seedListeners()
      const { page, close } = await openPage("", { width, locale: "ru-RU", touch: width === 320 })
      try {
        await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } }))
        for (const kind of ["proxy", "forward"]) {
          const row = page.locator(`[data-ingress=${kind}] [data-slot=listener-endpoint]`)
          const button = row.getByRole("button", { name: /^Копировать/ })
          await button.waitFor()
          await page.evaluate(() => document.fonts.ready)
          const area = await button.boundingBox()
          const line = await row.boundingBox()
          const arrow = kind === "forward" ? row.locator("[data-slot=listener-arrow]") : null
          const before = await arrow?.boundingBox()
          assert.ok(area.width >= line.width * (arrow ? 0.44 : 0.95))
          await button.click({ position: { x: area.width - 6, y: area.height / 2 } })
          const feedback = button.getByText("Скопировано", { exact: true })
          await feedback.waitFor()
          assert.ok(await feedback.evaluate((text) => text.scrollWidth <= text.clientWidth))
          const words = await feedback.boundingBox()
          assert.ok(words.x + words.width <= area.x + area.width)
          if (arrow) assert.deepEqual(await arrow.boundingBox(), before)
        }
      } finally { await close() }
    }
  })

  test("Copy takes only the listening address and port, and selects them when the clipboard refuses", async () => {
    seedListeners()
    const { page, close } = await open("")
    try {
      await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
        writeText: async (text) => {
          if (window.copied) throw new Error("Clipboard unavailable")
          window.copied = text
        },
      } }))
      const proxy = tile(page, "Laptop proxy")
      const address = BR0.address + ":1080"
      const copy = proxy.getByRole("button", { name: "Copy " + address })
      await copy.hover()
      assert.equal(await copy.getByText(address, { exact: true }).evaluate((el) => getComputedStyle(el).cursor), "pointer")
      await copy.click()
      assert.equal(await page.evaluate(() => window.copied), address)
      const forward = tile(page, "NAS SSH")
      assert.equal(await forward.getByRole("button", { name: "Copy " + BR0.address + ":2222" }).count(), 1)
      await forward.getByRole("button", { name: "Copy " + BR0.address + ":2222" }).click()
      assert.equal(await page.evaluate(() => getSelection().toString()), BR0.address + ":2222")
      /* Over plain HTTP non-localhost origins navigator.clipboard is absent; the legacy fallback still copies. */
      await page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true })
        window.legacyCopied = false
        document.execCommand = (cmd) => {
          if (cmd !== "copy") return false
          window.legacyCopied = getSelection().toString() === document.activeElement?.value || document.activeElement?.value
          return true
        }
      })
      await forward.getByRole("button", { name: "Copy " + BR0.address + ":2222" }).click()
      await forward.getByRole("status").filter({ hasText: "Copied" }).waitFor({ state: "attached" })
      assert.equal(await page.evaluate(() => window.legacyCopied), true)
    } finally { await close() }
  })

  test("a dialog picker scrolls its own list, drops an option tip on scroll and closes only when the field leaves view", async () => {
    manyServers(40)
    const { page, close } = await openPage("", { width: 390, height: 390 })
    try {
      await chooseConnection(page, "Proxy")
      const dialog = page.getByRole("dialog", { name: "New proxy", includeHidden: true })
      const exit = dialog.getByRole("combobox", { name: "Exit", exact: true })
      await exit.click()
      const picker = opened(page)
      const list = picker.locator("[cmdk-list]")
      await picker.locator("[cmdk-input]").fill("Node")
      await picker.locator("[cmdk-item] [data-slot=bars]").first().hover()
      const tip = page.locator("[role=tooltip]")
      await tip.waitFor()
      const box = await picker.boundingBox()
      assert.ok(box.y >= 15 && box.y + box.height <= 375, `picker at ${box.y} + ${box.height}`)
      await list.evaluate((el) => { el.scrollTop += 2 })
      await tip.waitFor({ state: "detached" })
      assert.ok(await list.evaluate((el) => el.scrollTop > 0))
      await dialog.evaluate((el) => { el.scrollTop = el.scrollHeight })
      await picker.waitFor({ state: "detached" })
      await page.locator("[data-slot=popover-content]").waitFor({ state: "detached" })
      assert.ok(await dialog.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1))
      await allowBox(dialog).click()
      await opened(page).locator("[cmdk-input]").fill("192.168.1.9")
      await opened(page).getByRole("option", { name: /192.168.1.9/ }).click()
      await chips(dialog).first().waitFor()
      assert.ok(await opened(page).isVisible(), "the well stays anchored as the first chip replaces its button")
    } finally { await close() }
  })

  test("on a phone the new forms start quiet with both actions in view, and Create marks each blank field", async () => {
    for (const name of ["Proxy", "Port forward"]) {
      const { page, close } = await openPage("", { width: 390, height: 700, touch: true })
      try {
        await chooseConnection(page, name)
        const dialog = page.getByRole("dialog", { name: `New ${name.toLowerCase()}` })
        const create = dialog.getByRole("button", { name: "Create", exact: true })
        await create.waitFor()
        assert.equal(await dialog.locator("[aria-invalid=true]").count(), 0)
        for (const action of ["Cancel", "Create"]) {
          const inside = await dialog.getByRole("button", { name: action, exact: true }).evaluate((el) => {
            const rect = el.getBoundingClientRect()
            const parent = el.closest('[role="dialog"]').getBoundingClientRect()
            return rect.top >= parent.top && rect.bottom <= Math.min(parent.bottom, innerHeight)
          })
          assert.ok(inside, `${action} is visible without scrolling`)
        }
        if (name === "Port forward") {
          const marked = () => dialog.getByRole("alert").allInnerTexts()
          await pressOver(create, dialog.getByLabel("Port", { exact: true }))
          assert.deepEqual(await marked(), ["Required", "Required", "Required"], "the port, the target and its port")
          await dialog.getByLabel("Port", { exact: true }).fill("2222")
          await dialog.getByLabel("Target", { exact: true }).fill("example.org")
          assert.deepEqual(await marked(), ["Required"])
          await pressOver(create, dialog.getByLabel("Target port", { exact: true }))
          await dialog.getByLabel("Target port", { exact: true }).fill("443")
          assert.deepEqual(await marked(), [])
        }
      } finally {
        await close()
      }
    }
  })

  test("in a proxy's dialog Enter in a field is Create, a port the daemon refuses takes the keys, and the password says what it waits for", async () => {
    for (const [locale, engine, words] of [["en-US", "chromium", { kind: /Proxy/, user: "Username", password: "Password", first: "Enter a username first", port: "Port" }],
      ["ru-RU", "webkit", { kind: /Прокси/, user: "Имя пользователя", password: "Пароль", first: "Сначала укажите имя", port: "Порт" }]]) {
      daemon.reset()
      const { page, close } = await openPage("", { locale, engine })
      try {
        await page.locator("[data-slot=add-connection]").first().click()
        await connectionKind(page, words.kind).click()
        const dialog = page.getByRole("dialog")
        const field = (label) => dialog.getByLabel(label, { exact: true })
        const password = field(words.password)
        assert.deepEqual([await password.getAttribute("placeholder"), await password.getAttribute("readonly")], [words.first, ""])
        await field(words.user).fill("family")
        assert.deepEqual([await password.getAttribute("placeholder"), await password.getAttribute("readonly")], ["", null])
        await field(words.user).press("Enter")
        await until(() => password.evaluate((el) => el === document.activeElement), "Enter over a missing password takes the keys to it")
        assert.equal(creates().length, 0)
        await password.fill("s3cret")
        await page.route("**/api/slots/*", (r) => r.fulfill({ status: 409, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "conflict", reason: "portBusy", message: "Port in use" }) }), { times: 1 })
        await password.press("Enter")
        await until(() => field(words.port).evaluate((el) => el === document.activeElement && el.getAttribute("aria-invalid") === "true"), "the keys on the refused port")
        await field(words.port).fill("1090")
        await field(words.port).press("Enter")
        await dialog.waitFor({ state: "detached" })
        assert.deepEqual(creates().map((r) => JSON.parse(r.body).ingress.port), [1090])
      } finally { await close() }
    }
  })

  test("a field marked and focused with the keys shows both, unlike one only marked", async () => {
    for (const theme of ["light", "dark"]) {
      const { page, close } = await openPage("", { theme })
      try {
        await chooseConnection(page, "Port forward")
        const dialog = page.getByRole("dialog")
        const [port, target] = ["Port", "Target"].map((label) => dialog.getByLabel(label, { exact: true }))
        const look = (el) => el.evaluate((node) => { const { boxShadow, borderColor } = getComputedStyle(node); return { boxShadow, borderColor } })
        const rest = await look(target)
        await dialog.getByRole("button", { name: "Create", exact: true }).press("Enter")
        await until(() => port.evaluate((el) => el === document.activeElement), "the keys on the first one marked")
        await until(() => page.evaluate(() => document.getAnimations().length === 0), "still")
        const [focused, marked] = [await look(port), await look(target)]
        assert.notEqual(focused.boxShadow, marked.boxShadow, `${theme}: the focus ring`)
        assert.equal(focused.borderColor, marked.borderColor, `${theme}: the same mark`)
        assert.notEqual(marked.borderColor, rest.borderColor)
      } finally { await close() }
    }
  })

  test("when all 32 LAN places are taken the VPN Client option still works", async () => {
    const slots = new Map(Array.from({ length: 32 }, (_, i) => {
      const id = `f${i}`
      return [id, slotView(id, 1, { name: `Forward ${i}`, exit: { kind: "direct" }, ingress: { ...FORWARD, port: 2222 + i } })]
    }))
    daemon.set({ slots })
    const { page, close } = await openPage("", { width: 320, height: 640, touch: true })
    try {
      await addConnection(page).tap()
      for (const name of ["Network", "Proxy", "Port forward"]) {
        const item = connectionKind(page, name)
        assert.equal(await item.isDisabled(), true)
        await item.getByText("Full · 32 of 32").waitFor()
      }
      await connectionKind(page, /VPN Client/).tap()
      await newSlot(page).waitFor()
      assert.equal(creates().length, 0)
    } finally {
      await close()
    }
  })

  test("a second proxy opens with an unassigned port", async () => {
    seedListeners()
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /Proxy/)
      const dialog = page.getByRole("dialog", { name: "New proxy" })
      assert.equal(await dialog.getByLabel("Port", { exact: true }).inputValue(), "1081")
      assert.equal(await dialog.getByRole("button", { name: "Create", exact: true }).isEnabled(), true)
    } finally {
      await close()
    }
  })

  test("proxies, forwards and VPN Clients share one board and keep separate capacities", async () => {
    seedListeners()
    const { page, close } = await open("")
    try {
      await addConnection(page).click()
      assert.equal(await page.getByRole("menu").getByText(/of 32/).count(), 0, "spare capacity needs no warning")
      assert.equal(await connectionKind(page, /Port forward/).isEnabled(), true)
      await page.keyboard.press("Escape")
      await page.setViewportSize({ width: 1440, height: 1020 })
      await tile(page, "Laptop proxy").getByText("HTTP + SOCKS5 · UDP", { exact: true }).waitFor({ state: "attached" })
      assert.equal(await tile(page, "Laptop proxy").locator("[data-slot=listener-protocol]").count(), 0, "a proxy at its default shows no protocol")
      for (const name of ["Laptop proxy", "NAS SSH"]) {
        await tile(page, name).waitFor()
        assert.doesNotMatch(await tile(page, name).innerText(), /VPN Client|wgclt|Unrouted/, `${name} says nothing of UniFi`)
      }
      await tile(page, "EU").waitFor()
      assert.deepEqual(await board(page).locator(":scope > li > [role=group]").evaluateAll((tiles) => tiles.map((t) => t.getAttribute("aria-label"))), ["EU", "Laptop proxy", "NAS SSH"], "connections in category order")
    } finally {
      await close()
    }
  })

  test("a refused Exit appears under Exit on proxy creation", async () => {
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /Proxy/)
      const dialog = page.getByRole("dialog", { name: "New proxy" })
      await page.route("**/api/slots/*", (r) => r.fulfill({ status: 422, headers: { "Sidegate-Revision": "1" },
        json: { kind: "validation", reason: "serverGone", message: "That server is gone." } }))
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      const exit = dialog.locator("[data-slot=field]").filter({ has: page.getByText("Exit", { exact: true }) })
      assert.equal(await exit.locator("[data-slot=field-error]").innerText(), "Server removed")
      assert.equal(await page.locator("[data-sonner-toast]").count(), 0)
    } finally {
      await close()
    }
  })

  test("Add proxy makes one on the host's interface and its address, in one create with its Exit, and its tile lands", async () => {
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /Proxy/)
      const dialog = page.getByRole("dialog", { name: "New proxy" })
      await dialog.waitFor()
      await dialog.getByLabel("Port", { exact: true }).fill("1090")
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      const [create] = await until(() => creates().length === 1 && creates(), "the create")
      const body = JSON.parse(create.body)
      assert.deepEqual(body.ingress, { kind: "proxy", ...LAN, port: 1090, allow: [], username: "", udp: true }, "no sign-in, open to the subnet")
      assert.equal(typeof body.name, "string")
      await dialog.waitFor({ state: "detached" })
      await tile(page, body.name).waitFor()
      assert.equal(daemon.slot(create.path.split("/").at(-1)).unifi, undefined, "no VPN Client in UniFi")
      await page.reload()
      await tile(page, body.name).getByText(/:1090/).waitFor()
      assert.equal(creates().length, 1, "a reload shows the proxy without a second create")
    } finally {
      await close()
    }
  })

  test("a proxy's settings save its listener whole by setIngress, its password kept unsent under the same user", async () => {
    seedListeners()
    const { page, close } = await open("")
    try {
      await tile(page, "Laptop proxy").locator("[data-slot=listener-settings]").click()
      const dialog = page.getByRole("dialog", { name: "Settings of Laptop proxy" })
      await dialog.waitFor()
      assert.equal(await dialog.getByLabel("Password", { exact: true }).inputValue(), "", "a password is never read back")
      await dialog.getByLabel("Port", { exact: true }).fill("1085")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      const [edit] = await until(() => requests("PUT", "api/slots/socks").length === 1 && requests("PUT", "api/slots/socks"), "the edit")
      assert.deepEqual(JSON.parse(edit.body), { kind: "setIngress", ingress: { ...PROXY, port: 1085 } }, "no password sent")
      assert.equal(edit.ifMatch, '"1"')
      await dialog.waitFor({ state: "detached" })
      assert.deepEqual([daemon.slot("socks").ingress.port, daemon.password("socks")], [1085, "s3cret"], "the password it had stays")
    } finally {
      await close()
    }
  })

  test("a bridge with two addresses is one choice with both its subnets", async () => {
    daemon.changeHost({ interfaces: [BR0, BR0_2, BR10] })
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /Port forward/)
      const dialog = page.getByRole("dialog", { name: "New port forward" })
      await dialog.waitFor()
      await dialog.getByText("Choose networks first").waitFor()
      const choice = networksOf(dialog)
      assert.equal(await words(choice), "Choose networks")
      await choice.click()
      assert.deepEqual(await options(page), ["br0 192.168.1.0/24 192.168.2.0/24", "br10 10.10.0.0/24"])
      await page.getByRole("option", { name: /br0/ }).click()
      await page.keyboard.press("Escape")
      assert.equal(await words(choice), "br0 · 192.168.1.0/24 · 192.168.2.0/24")
      await dialog.getByText("All clients on the selected networks").waitFor()
      await dialog.getByLabel("Port", { exact: true }).fill("2223")
      await dialog.getByLabel("Target", { exact: true }).fill("192.168.2.20")
      await dialog.getByLabel("Target port", { exact: true }).fill("22")
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      const [create] = await until(() => creates().length === 1 && creates(), "the create")
      assert.deepEqual(JSON.parse(create.body).ingress, { kind: "forward", interfaces: ["br0"], port: 2223, allow: [], target: "192.168.2.20", targetPort: 22, network: "tcp" })
      await dialog.waitFor({ state: "detached" })
      const made = tile(page, JSON.parse(create.body).name)
      await made.locator("[data-slot=listener-addresses]").click()
      assert.deepEqual(await copies(page), ["192.168.1.1:2223", "192.168.2.1:2223"], "neither address stands for the other")
    } finally {
      await close()
    }
  })

  test("a stored listener keeps a network the host no longer has, marked, until it is let go for good", async () => {
    seedListeners()
    daemon.changeHost({ interfaces: [BR10] })
    const { page, close } = await open("")
    try {
      await tile(page, "NAS SSH").getByText("Interface down", { exact: true }).waitFor()
      const dialog = await settingsOf(page, "NAS SSH")
      const choice = networksOf(dialog)
      assert.equal(await words(choice), "br0")
      assert.equal(await dialog.getByRole("alert").count(), 0, "kept where it is stored")
      await dialog.getByLabel("Port", { exact: true }).fill("2224")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      const [edit] = await until(() => edits("nas").length === 1 && edits("nas"), "the edit")
      assert.deepEqual(JSON.parse(edit.body), { kind: "setIngress", ingress: { ...FORWARD, port: 2224 } }, "on br0 still")
      await dialog.waitFor({ state: "detached" })

      await settingsOf(page, "NAS SSH")
      await choice.click()
      assert.deepEqual(await options(page), ["br10 10.10.0.0/24", "br0 not found"])
      await page.getByRole("option", { name: /br0/ }).click()
      await page.getByRole("option", { name: /br10/ }).click()
      assert.deepEqual(await options(page), ["br10 10.10.0.0/24", "br0 not found"], "still there to take back")
      await page.keyboard.press("Escape")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await dialog.waitFor({ state: "detached" })
      assert.deepEqual(daemon.slot("nas").ingress.interfaces, ["br10"])
    } finally {
      await close()
    }
  })

  test("a proxy under a new username needs a new password, sent with it", async () => {
    seedListeners()
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page, "Laptop proxy")
      const save = dialog.getByRole("button", { name: "Save", exact: true })
      assert.equal(await dialog.getByLabel("Password", { exact: true }).getAttribute("placeholder"), "Unchanged")
      const user = dialog.getByLabel("Username", { exact: true })
      const removal = dialog.getByText("Saving will remove the username and password.")
      assert.equal(await removal.count(), 0)
      await user.fill("")
      await removal.waitFor()
      assert.equal(await user.getAttribute("placeholder"), "No sign-in required")
      assert.equal(edits("socks").length, 0)
      await user.fill("kids")
      await removal.waitFor({ state: "detached" })
      await dialog.getByText("A new username needs a new password.").waitFor()
      assert.equal(await dialog.getByLabel("Password", { exact: true }).getAttribute("placeholder"), "")
      await pressOver(save, dialog.getByLabel("Password", { exact: true }))
      await dialog.getByLabel("Password", { exact: true }).fill("n3w")
      await save.click()
      const [edit] = await until(() => edits("socks").length === 1 && edits("socks"), "the edit")
      assert.deepEqual(JSON.parse(edit.body), { kind: "setIngress", ingress: { ...PROXY, username: "kids", password: "n3w" } })
      await dialog.waitFor({ state: "detached" })
      assert.equal(daemon.password("socks"), "n3w")
    } finally {
      await close()
    }
  })

  test("refuses what the daemon would before sending: a system port, a colon or 256 bytes in a sign-in", async () => {
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /Proxy/)
      const dialog = page.getByRole("dialog", { name: "New proxy" })
      await dialog.waitFor()
      const create = dialog.getByRole("button", { name: "Create", exact: true })
      const field = (label) => dialog.getByLabel(label, { exact: true })
      await field("Port").fill("80")
      await dialog.getByText("A port from 1024 to 65535").waitFor()
      await field("Port").fill("1090")
      await addAllow(page, dialog, "192.168.1.7\n192.168.1.0/25")
      await field("Username").fill("a:b")
      await dialog.getByText("No colon or control characters").waitFor()
      await field("Username").fill("x".repeat(256))
      await dialog.getByText("At most 255 bytes").waitFor()
      await field("Username").fill("family")
      await field("Password").fill("я".repeat(128))
      await dialog.getByText("At most 255 bytes").waitFor()
      await pressOver(create, field("Password"))
      await field("Password").fill("s3cret")
      await create.click()
      const [made] = await until(() => creates().length === 1 && creates(), "the create")
      assert.deepEqual(JSON.parse(made.body).ingress, { kind: "proxy", ...LAN, port: 1090, allow: ["192.168.1.0/25", "192.168.1.7/32"], username: "family", password: "s3cret", udp: true })
    } finally {
      await close()
    }
  })

  test("a forward accepts a hostname or unicast IPv4 address and a target port from 1", async () => {
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /Port forward/)
      const dialog = page.getByRole("dialog", { name: "New port forward" })
      await dialog.waitFor()
      await dialog.getByLabel("Port", { exact: true }).fill("2223")
      await dialog.getByLabel("Target port", { exact: true }).fill("0")
      await dialog.getByText("A port from 1 to 65535").waitFor()
      await dialog.getByLabel("Target port", { exact: true }).fill("53")
      assert.equal(await dialog.getByText("A port from 1 to 65535").count(), 0)
      const target = dialog.getByLabel("Target", { exact: true })
      const create = dialog.getByRole("button", { name: "Create", exact: true })
      for (const invalid of ["::1", "127.0.0.1", "a..b", "1.2.3", "nas:80"]) {
        await target.fill(invalid)
        await dialog.getByText("Enter a hostname or unicast IPv4 address").waitFor()
        await pressOver(create, target)
      }
      await target.fill("NAS.home")
      assert.equal(await target.getAttribute("aria-invalid"), null)
      await target.fill("192.168.1.25")
      const warning = dialog.getByText("Direct blocks this address.")
      assert.equal(await warning.count(), 0)
      await dialog.getByRole("combobox", { name: "Exit", exact: true }).click()
      await opened(page).getByText("Direct", { exact: true }).click()
      await warning.waitFor()
      assert.equal(await target.getAttribute("aria-invalid"), null, "a warning, which Create sends")
      await target.fill("203.0.113.7")
      assert.equal(await warning.count(), 0)
    } finally {
      await close()
    }
  })
})

/** Three networks UniFi names, the first br0, and one more it doesn't. */
const HOME = { ...BR0, network: "Default" }
const IOT = { name: "br20", address: "192.168.20.1", prefix: "192.168.20.0/24", ipv6: false, network: "IoT" }
const GUEST = { name: "br30", address: "192.168.30.1", prefix: "192.168.30.0/24", ipv6: false, network: "Guest" }
const stored = (id, name, ingress) => slotView(id, 1, { name, exit: { kind: "direct" }, ingress })
const seedSlots = (...slots) => {
  daemon.changeHost({ interfaces: [HOME, IOT, GUEST] })
  daemon.set({ slots: new Map(slots.map((slot, i) => [slot.id, { ...slot, createdAt: new Date(Date.now() + i * 1000).toISOString() }])) })
}

describe("a listener on several networks", () => {
  test("the client picker reads fresh on open, filters as networks change, and keeps manual entries", async () => {
    seedSlots(stored("desk", "Desk", { ...PROXY, username: "" }))
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page, "Desk")
      const trigger = allowBox(dialog)
      const manual = "192.168.1.99, 192.168.1.98\n192.168.1.0/25"
      assert.equal(requests("GET", "api/unifi/clients").length, 0, "no eager read before opening the picker")
      const menu = opened(page)
      await trigger.click()
      await pasteAllow(page, manual)
      await menu.getByRole("option", { name: /MacBook/ }).waitFor()
      assert.equal(await menu.getByRole("option", { name: /Hall camera/ }).count(), 0)
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })
      await networksOf(dialog).click()
      await page.getByRole("option", { name: /IoT/ }).click()
      await page.keyboard.press("Escape")
      await trigger.click()
      await menu.locator("[cmdk-input]").fill("camera")
      await menu.getByRole("option", { name: /Hall camera/ }).click()
      assert.deepEqual((await chips(dialog).allInnerTexts()).map((s) => s.replace(/\s+/g, " ")), ["192.168.1.0/25", "192.168.1.98", "192.168.1.99", "Hall camera 192.168.20.8"])
      await page.keyboard.press("Escape")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      assert.equal(requests("GET", "api/unifi/clients").length, 2, "reopening refreshes the inventory inside the dialog")
      assert.deepEqual(JSON.parse(edits("desk")[0].body).ingress.allow, ["192.168.1.0/25", "192.168.1.98/32", "192.168.1.99/32", "192.168.20.8/32"])
    } finally { await close() }
  })

  test("the client picker retries inside a forward while manual changes save even if UniFi fails", async () => {
    seedListeners()
    daemon.set({ readFails: { "api/unifi/clients": 2 } })
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page, "NAS SSH")
      await chips(dialog).locator("[data-part=remove-match]").click()
      await allowBox(dialog).click()
      const retry = opened(page).getByRole("button", { name: "Retry" })
      await retry.click()
      await until(() => requests("GET", "api/unifi/clients").length === 2, "retry asks again")
      await retry.waitFor()
      const entry = opened(page).locator("[cmdk-input]")
      await entry.fill("192.168.1.42")
      await entry.press("Enter")
      await page.keyboard.press("Escape")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(daemon.slot("nas").ingress.allow, ["192.168.1.42/32"])
      const reopened = await settingsOf(page, "NAS SSH")
      await allowBox(reopened).click()
      await opened(page).getByRole("option", { name: /MacBook/ }).waitFor()
      assert.equal(requests("GET", "api/unifi/clients").length, 3)
    } finally { await close() }
  })

  test("without a key the client picker makes no request, and a refused key shows its reason without Retry", async () => {
    seedListeners()
    daemon.set({ unifiTrouble: "noKey" })
    const { page, close } = await openPage("", { width: 390, touch: true })
    try {
      const dialog = await settingsOf(page, "Laptop proxy")
      await allowBox(dialog).tap()
      const entry = opened(page).getByPlaceholder("Enter IPv4 or CIDR")
      await opened(page).getByText(/UniFi API key in Settings/).waitFor()
      assert.ok(await entry.evaluate((el) => document.activeElement === el))
      await entry.fill("192.168.1.44")
      await entry.press("Enter")
      await page.keyboard.press("Escape")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(daemon.slot("socks").ingress.allow, ["192.168.1.44/32"])
      assert.equal(requests("GET", "api/unifi/clients").length, 0)

      daemon.set({ unifiTrouble: "keyRefused" })
      await page.reload()
      const refusedDialog = await settingsOf(page, "Laptop proxy")
      assert.equal(requests("GET", "api/unifi/clients").length, 0, "still lazy with a refused key")
      await allowBox(refusedDialog).tap()
      const menu = opened(page)
      await menu.getByText("Key refused").waitFor()
      assert.ok(await menu.getByPlaceholder("Enter IPv4 or CIDR").evaluate((el) => document.activeElement === el))
      assert.equal(requests("GET", "api/unifi/clients").length, 0)
      assert.equal(await menu.getByRole("button", { name: "Retry" }).count(), 0, "keyRefused shows no futile Retry")
      await page.keyboard.press("Escape")
      await refusedDialog.getByRole("button", { name: "Cancel", exact: true }).click()
    } finally { await close() }
  })

  test("removing the first of two addresses and adding it back leaves Save disabled", async () => {
    seedSlots(stored("desk", "Desk", { ...PROXY, username: "", allow: ["192.168.1.14/32", "192.168.1.20/32"] }))
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page, "Desk")
      await chips(dialog).first().locator("[data-part=remove-match]").click()
      await addAllow(page, dialog, "192.168.1.14")
      assert.deepEqual((await chips(dialog).allInnerTexts()).map((s) => s.replace(/\s+/g, " ")), ["MacBook Pro 192.168.1.14", "NAS 192.168.1.20"])
      assert.ok(await dialog.getByRole("button", { name: "Save", exact: true }).isDisabled())
    } finally { await close() }
  })

  test("no selected network focuses manual entry on touch and reads no clients", async () => {
    seedListeners()
    const { page, close } = await openPage("", { width: 390, touch: true })
    try {
      const dialog = await settingsOf(page, "Laptop proxy")
      await networksOf(dialog).tap()
      await opened(page).getByRole("button", { name: "Clear", exact: true }).tap()
      assert.equal(await words(networksOf(dialog)), "Choose networks")
      await page.keyboard.press("Escape")
      await page.locator("[data-slot=popover-content]").waitFor({ state: "detached" })
      await allowBox(dialog).tap()
      const input = opened(page).getByPlaceholder("Enter IPv4 or CIDR")
      assert.ok(await input.evaluate((el) => document.activeElement === el))
      assert.equal(requests("GET", "api/unifi/clients").length, 0)
    } finally { await close() }
  })

  test("manual entries keep rejected text, confirm a masked network and restore focus on removal", async () => {
    seedListeners()
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page, "Laptop proxy")
      await allowBox(dialog).click()
      const menu = opened(page)
      const input = menu.getByPlaceholder("Search clients or enter IPv4/CIDR")
      await pasteAllow(page, "192.168.1.14, 10.0.0.2/24\nbad 192.168.1.14/32")
      assert.equal(await input.inputValue(), "10.0.0.2/24, bad")
      await menu.getByRole("alert").filter({ hasText: /Add CIDRs with host bits.*valid IPv4/ }).waitFor()
      assert.deepEqual((await chips(dialog).allInnerTexts()).map((s) => s.replace(/\s+/g, " ")), ["MacBook Pro 192.168.1.14"])
      await input.fill("192.168.1.14/32")
      assert.ok(await menu.getByRole("option", { name: "Already allowed" }).isDisabled())
      await input.fill("10.0.0.2/24")
      await menu.getByRole("option", { name: "Add 10.0.0.0/24" }).click()
      await page.keyboard.press("Escape")
      assert.deepEqual((await chips(dialog).allInnerTexts()).map((s) => s.replace(/\s+/g, " ")), ["10.0.0.0/24", "MacBook Pro 192.168.1.14"])
      await chips(dialog).first().locator("[data-part=remove-match]").press("Enter")
      const remove = chips(dialog).locator("[data-part=remove-match]")
      assert.ok(await remove.evaluate((el) => document.activeElement === el))
      await remove.press("Enter")
      assert.ok(await allowBox(dialog).evaluate((el) => document.activeElement === el))
      assert.ok(await dialog.getByRole("button", { name: "Save", exact: true }).isDisabled())
    } finally { await close() }
  })

  describe("editing an allowed client in its chip", () => {
    const ALLOW = ["192.168.1.0/25", "192.168.1.200/32"]
    const seedProxy = (allow = ALLOW) => seedSlots(stored("desk", "Desk", { ...PROXY, username: "", allow }))
    const menu = (page) => page.locator("[data-slot=popover-content][data-state=open]").filter({ has: page.locator("[data-slot=chip-editor]") })
    const field = (page) => menu(page).locator("input")
    const edit = (dialog, entry) => dialog.getByRole("button", { name: `Edit ${entry}`, exact: true })
    const gone = (page) => page.locator("[data-slot=popover-content]").waitFor({ state: "detached" })
    const focused = (locator) => locator.evaluate((el) => el === document.activeElement)
    /** A press on the dialog's title, which the open popover covers from a locator's own press. */
    const pressTitle = async (page, touch = false) => {
      const { x, y } = await page.locator("[data-slot=dialog-title]").boundingBox()
      await (touch ? page.touchscreen.tap(x + 4, y + 4) : page.mouse.click(x + 4, y + 4))
    }
    const said = async (dialog) => (await chips(dialog).allInnerTexts()).map((s) => s.trim())

    test("Save or Enter puts what is typed in its place, with no list of clients beside it", async () => {
      seedProxy()
      const { page, close } = await open("")
      try {
        const dialog = await settingsOf(page, "Desk")
        await edit(dialog, "192.168.1.0/25").click()
        assert.deepEqual([await field(page).inputValue(), await focused(field(page)), await field(page).evaluate((el) => el.selectionEnd)], ["192.168.1.0/25", true, 14])
        assert.equal(await words(menu(page)), "Save")
        assert.equal(await dialog.locator("[data-editing=true]").innerText(), "192.168.1.0/25")
        await field(page).fill("192.168.1.0/26")
        await menu(page).getByRole("button", { name: "Save", exact: true }).click()
        await gone(page)
        assert.deepEqual(await said(dialog), ["192.168.1.0/26", "192.168.1.200"])
        await until(() => focused(edit(dialog, "192.168.1.0/26")), "the keys on what took its place")
        await edit(dialog, "192.168.1.200").press("Enter")
        await field(page).fill("192.168.1.201, 192.168.1.202")
        await page.keyboard.press("Enter")
        await gone(page)
        assert.equal(requests("GET", "api/unifi/clients").length, 0, "no clients read for an edit")
        await dialog.getByRole("button", { name: "Save", exact: true }).click()
        await dialog.waitFor({ state: "hidden" })
        assert.deepEqual(JSON.parse(edits("desk")[0].body).ingress.allow, ["192.168.1.0/26", "192.168.1.201/32", "192.168.1.202/32"])
      } finally { await close() }
    })

    test("an address with no name and a CIDR are dashed and edited; a named device is solid and only removed", async () => {
      seedProxy(["192.168.1.0/25", "192.168.1.200/32", "192.168.1.201/32"])
      const { page, close } = await open("")
      try {
        const dialog = await settingsOf(page, "Desk")
        await allowBox(dialog).click()
        await opened(page).getByRole("option", { name: /MacBook/ }).click()
        await page.keyboard.press("Escape")
        await gone(page)
        const looks = () => chips(dialog).evaluateAll((els) => els.map((el) => [el.innerText.replace(/\s+/g, " ").trim(), el.matches("[data-manual]") && getComputedStyle(el).borderTopStyle === "dashed", el.querySelector("[data-part=edit-match]") !== null]))
        const [range, mac] = [["192.168.1.0/25", true, true], ["MacBook Pro 192.168.1.14", false, false]]
        assert.deepEqual(await looks(), [range, mac, ["192.168.1.200", true, true], ["192.168.1.201", true, true]])
        await dialog.getByText("MacBook Pro", { exact: true }).click()
        assert.equal(await page.locator("[data-slot=popover-content]").count(), 0, "a press on it opens nothing")
        /* An address edited into a device's is that device, whose × has the keys. */
        await edit(dialog, "192.168.1.200").click()
        assert.equal(await menu(page).locator("[cmdk-list], [data-slot=subnet-map]").count(), 0)
        await field(page).fill("192.168.1.20")
        await page.keyboard.press("Enter")
        await gone(page)
        assert.deepEqual(await looks(), [range, mac, ["NAS 192.168.1.20", false, false], ["192.168.1.201", true, true]])
        await until(() => focused(dialog.getByRole("button", { name: "Remove NAS · 192.168.1.20", exact: true })), "the keys on its ×")
      } finally { await close() }
    })

    test("the same entry, a press outside and Escape change nothing, and a refusal keeps the text and says why", async () => {
      seedProxy()
      const { page, close } = await open("")
      try {
        const dialog = await settingsOf(page, "Desk")
        const chip = edit(dialog, "192.168.1.200")
        for (const [what, act] of Object.entries({
          "the same text": () => page.keyboard.press("Enter"),
          "the same address as a prefix": async () => { await field(page).fill("192.168.1.200/32"); await page.keyboard.press("Enter") },
          "a press outside": async () => { await field(page).fill("192.168.1.7"); await pressTitle(page) },
          Escape: async () => { await field(page).fill("192.168.1.7"); await page.keyboard.press("Escape") },
        })) {
          await chip.press("Enter")
          await field(page).waitFor()
          await act()
          await gone(page)
          await until(() => focused(chip), `${what}: the keys back`)
          assert.deepEqual([await said(dialog), await dialog.getByRole("button", { name: "Save", exact: true }).isDisabled()], [["192.168.1.0/25", "192.168.1.200"], true], what)
        }
        await chip.click()
        for (const [text, why] of [["bad", "Enter a valid IPv4 address or CIDR"], ["192.168.1.0/25", "Already allowed"], ["10.0.0.2/24", "Host bits are set. Use 10.0.0.0/24"], ["192.168.1.9, bad", "Enter a valid IPv4 address or CIDR"]]) {
          await field(page).fill(text)
          await page.keyboard.press("Enter")
          assert.deepEqual([await menu(page).getByRole("alert").innerText(), await field(page).inputValue()], [why, text])
        }
        await field(page).fill("")
        await page.keyboard.press("Enter")
        assert.equal(await menu(page).getByRole("button", { name: "Save", exact: true }).isDisabled(), true)
        await page.keyboard.press("Escape")
        await gone(page)
        assert.deepEqual(await said(dialog), ["192.168.1.0/25", "192.168.1.200"])
        await allowBox(dialog).click()
        await opened(page).getByRole("option", { name: /MacBook/ }).waitFor()
      } finally { await close() }
    })

    test("a full list still takes one entry in another's place, and no more", async () => {
      seedProxy(Array.from({ length: 64 }, (_, i) => `10.9.${i}.0/24`).toSorted())
      const { page, close } = await open("")
      try {
        const dialog = await settingsOf(page, "Desk")
        await edit(dialog, "10.9.0.0/24").click()
        await field(page).fill("10.8.0.0/24, 10.8.1.0/24")
        await page.keyboard.press("Enter")
        assert.match(await menu(page).getByRole("alert").innerText(), /64/)
        await field(page).fill("10.8.0.0/24")
        await page.keyboard.press("Enter")
        await gone(page)
        assert.equal(await chips(dialog).count(), 64)
        await until(() => focused(edit(dialog, "10.8.0.0/24")), "the keys on it")
      } finally { await close() }
    })

    for (const [width, locale] of [[320, "en-US"], [360, "en-US"], [320, "ru-RU"], [360, "ru-RU"]]) test(`fits and takes the keys under a finger at ${width}px in ${locale}`, async () => {
      seedProxy()
      const { page, close } = await openPage("", { width, height: 800, locale, touch: true })
      try {
        await page.locator("[data-slot=listener-settings]").tap()
        const chip = page.getByRole("dialog", { includeHidden: true }).first().locator("[data-part=edit-match]").first()
        await chip.tap()
        await field(page).waitFor()
        assert.equal(await focused(field(page)), true)
        await field(page).fill("10.0.0.2/24")
        await page.keyboard.press("Enter")
        await menu(page).getByRole("alert").waitFor()
        const spills = await menu(page).evaluate((el) => [el, ...el.querySelectorAll("[data-slot=chip-editor], [data-slot=chip-editor] > *, [data-size=default]")].filter((at) => at.scrollWidth > at.clientWidth + 1 || at.getBoundingClientRect().left < 0 || at.getBoundingClientRect().right > innerWidth + 1).map((at) => at.outerHTML.slice(0, 120)))
        assert.deepEqual(spills, [])
        await pressTitle(page, true)
        await gone(page)
        await until(() => focused(chip), "the keys back on the chip")
        assert.equal(await chip.innerText(), "192.168.1.0/25", "the dialog open, its entry as it was")
      } finally { await close() }
    })
  })

  test("a UniFi outage offers Retry without a false empty search", async () => {
    seedListeners()
    daemon.set({ unifiTrouble: "notAnswering" })
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page, "Laptop proxy")
      await allowBox(dialog).click()
      const menu = opened(page)
      await menu.locator("[cmdk-input]").fill("Desk")
      const retry = menu.getByRole("button", { name: "Retry" })
      await retry.waitFor()
      assert.match(await words(menu), /Not answering/)
      assert.doesNotMatch(await words(menu), /Try again|No matches/)
      daemon.set({ unifiTrouble: null })
      await retry.click()
      await menu.locator("[cmdk-input]").clear()
      await menu.getByRole("option", { name: /MacBook/ }).waitFor()
    } finally { await close() }
  })

  test("Select all ticks every network there is now, Clear none, and the port and the hint follow", async () => {
    seedSlots(stored("other", "Guest proxy", { ...PROXY, username: "", interfaces: ["br30"] }))
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /Proxy/)
      const dialog = page.getByRole("dialog", { name: "New proxy", includeHidden: true })
      const choice = networksOf(dialog)
      const create = dialog.getByRole("button", { name: "Create", exact: true, includeHidden: true })
      const port = dialog.getByLabel("Port", { exact: true })
      assert.equal(await words(choice), "Choose networks")
      assert.equal(await dialog.getByRole("alert").count(), 0)
      assert.equal(await port.inputValue(), "1080")
      await choice.click()
      assert.deepEqual(await options(page), ["Default · br0 192.168.1.0/24", "IoT · br20 192.168.20.0/24", "Guest · br30 192.168.30.0/24"])
      const all = page.getByRole("button", { name: "Select all", exact: true })
      const clear = opened(page).getByRole("button", { name: "Clear", exact: true })
      await page.getByRole("option", { name: /Guest/ }).click()
      assert.equal(await port.inputValue(), "1081")
      await clear.click()
      assert.equal(await words(choice), "Choose networks")
      assert.equal(await clear.isDisabled(), true)
      assert.equal(await choice.getAttribute("aria-invalid"), "true", "none is no listener")
      await all.click()
      assert.equal(await words(choice), "3 networks")
      assert.equal(await all.isDisabled(), true)
      assert.equal(await page.getByRole("option", { name: /IoT/ }).getAttribute("aria-checked"), "true")
      assert.equal(await port.inputValue(), "1081", "free on them all")
      await page.getByRole("option", { name: /Guest/ }).click()
      assert.equal(await words(choice), "Default, IoT")
      assert.equal(await port.inputValue(), "1080")
      /* A search finds one by its subnet too. */
      await page.keyboard.type("30.0")
      await until(async () => (await options(page)).length === 1, "one left")
      assert.match((await options(page))[0], /Guest/)
      await page.keyboard.press("Escape")
      await dialog.getByText("All clients on the selected networks").waitFor()
      await addAllow(page, dialog, "10.0.0.0/8")
      await dialog.getByText("No allowed clients on Default, IoT").waitFor()
      await create.click()
      const [made] = await until(() => creates().length === 1 && creates(), "the create")
      assert.deepEqual(JSON.parse(made.body).ingress, { kind: "proxy", interfaces: ["br0", "br20"], port: 1080, allow: ["10.0.0.0/8"], username: "", udp: true }, "each by name, none to come")
      await dialog.waitFor({ state: "detached" })
    } finally { await close() }
  })

  test("an empty selection closes cleanly and a typed proxy port wins over the suggestion", async () => {
    seedSlots(stored("other", "Guest proxy", { ...PROXY, username: "", interfaces: ["br30"] }))
    const { page, close } = await open("")
    try {
      for (const kind of ["Network", "Proxy", "Port forward"]) {
        await chooseConnection(page, kind)
        const dialog = page.getByRole("dialog")
        if (kind === "Network") await networkPicker(dialog).waitFor()
        else await networksOf(dialog).getByText("Choose networks", { exact: true }).waitFor()
        assert.equal(await dialog.getByText("Choose networks first").count(), kind === "Network" ? 0 : 1)
        assert.equal(await dialog.getByRole("alert").count(), 0)
        await page.keyboard.press("Escape")
        await dialog.waitFor({ state: "detached" })
      }
      await chooseConnection(page, "Proxy")
      const dialog = page.getByRole("dialog")
      const port = dialog.getByLabel("Port", { exact: true })
      await port.fill("1082")
      await port.fill("1080")
      await networksOf(dialog).click()
      await page.getByRole("option", { name: /Guest/ }).click()
      await page.keyboard.press("Escape")
      assert.equal(await port.inputValue(), "1080")
      await dialog.getByText("Guest proxy listens on this port").waitFor()
    } finally { await close() }
  })

  test("a port clashes on any network it shares, unless two forwards take apart protocols, and one the gateway holds is refused", async () => {
    seedSlots(stored("iot", "IoT SSH", { ...FORWARD, allow: [], interfaces: ["br20"] }))
    const { page, close } = await open("")
    try {
      await chooseConnection(page, /Port forward/)
      const dialog = page.getByRole("dialog", { name: "New port forward" })
      const port = dialog.getByLabel("Port", { exact: true })
      const taken = dialog.getByText("IoT SSH listens on this port")
      await port.fill("2222")
      assert.equal(await taken.count(), 0, "on another network")
      await networksOf(dialog).click()
      await page.getByRole("option", { name: /IoT/ }).click()
      await page.keyboard.press("Escape")
      await taken.waitFor()
      const protocol = dialog.getByRole("toolbar", { name: "Protocol", exact: true })
      await protocol.getByRole("button", { name: "UDP" }).click()
      await protocol.getByRole("button", { name: "TCP" }).click()
      await taken.waitFor({ state: "detached" })
      await port.fill("51831")
      await dialog.getByText("Reserved by the gateway").waitFor()
      await protocol.getByRole("button", { name: "TCP" }).click()
      await protocol.getByRole("button", { name: "UDP" }).click()
      await dialog.getByText("Reserved by the gateway").waitFor({ state: "detached" })
      await port.fill("12341")
      await dialog.getByText("Reserved by the gateway").waitFor()
    } finally { await close() }
  })

  test("its tile opens each network's address with its own Copy, amber while one fails and red once none listens", async () => {
    seedSlots(stored("socks", "Laptop proxy", { ...PROXY, username: "", interfaces: ["br0", "br20"] }), stored("nas", "NAS SSH", { ...FORWARD, interfaces: ["br0", "br20", "br30"] }))
    const { page, close } = await open("")
    try {
      await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text) => { window.copied = text } } }))
      const proxy = tile(page, "Laptop proxy")
      const networks = proxy.locator("[data-slot=tile-networks]")
      assert.deepEqual([await words(networks), await cardWords(networks)], ["Default, IoT", "Default · br0\n192.168.1.1\nIoT · br20\n192.168.20.1"])
      assert.equal(await proxy.getByRole("button", { name: /^Copy/ }).count(), 0, "no one address stands for them all")
      const target = tile(page, "NAS SSH").locator("[data-slot=listener-target]")
      assert.equal(await target.textContent(), "192.168.1.20:22")
      assert.match(await cardWords(target), /^Default · br0\n192\.168\.1\.1\nIoT · br20\n192\.168\.20\.1\nGuest · br30\n.*\nTCP → 192\.168\.1\.20:22$/)

      const addresses = proxy.locator("[data-slot=listener-addresses]")
      assert.equal(await words(addresses), ":1080")
      await addresses.click()
      assert.deepEqual(await copies(page), ["192.168.1.1:1080", "192.168.20.1:1080"])
      await addressesOf(page).getByRole("button", { name: "Copy 192.168.20.1:1080" }).click()
      assert.equal(await page.evaluate(() => window.copied), "192.168.20.1:1080")

      daemon.failListener("socks", { br20: "port_busy" })
      const row = addressesOf(page).locator("[data-bridge=br20]")
      await row.getByText("Port in use", { exact: true }).waitFor()
      assert.equal(await addressesOf(page).locator("[data-bridge=br0]").getAttribute("data-ready"), "true")
      await page.keyboard.press("Escape")
      assert.deepEqual([await proxy.getAttribute("data-warns"), await proxy.getAttribute("data-failed")], ["true", null])
      await proxy.getByRole("button", { name: /Port in use on IoT/ }).waitFor()
      assert.equal(await page.locator("[data-slot=offline-summary]").count(), 0, "a working network isn't offline")
      await addresses.locator("[data-fault=warn]").waitFor()
      await proxy.locator("[data-slot=listener-settings]").click()
      const dialog = page.getByRole("dialog", { name: "Settings of Laptop proxy" })
      const note = dialog.locator("[id$='port-note']")
      await note.getByText("Port in use on IoT", { exact: true }).waitFor()
      assert.equal(await dialog.locator("[data-slot=listener-endpoints]").count(), 0)
      const port = dialog.getByLabel("Port", { exact: true })
      assert.equal(await port.getAttribute("aria-invalid"), null)
      assert.equal(await port.getAttribute("aria-describedby"), await note.getAttribute("id"))
      const border = () => port.evaluate((input) => getComputedStyle(input).borderTopColor)
      const bad = await border()
      await port.fill("1081")
      await note.waitFor({ state: "detached" })
      await port.blur()
      await until(async () => await border() !== bad, "the port tint clears")
      await port.fill("1080")
      await note.waitFor()
      const udp = dialog.getByRole("button", { name: "UDP", exact: true })
      await udp.click()
      await note.waitFor({ state: "detached" })
      await udp.click()
      await note.waitFor()
      await networksOf(dialog).click()
      await page.getByRole("option", { name: /IoT/ }).click()
      await page.keyboard.press("Escape")
      await note.waitFor({ state: "detached" })
      await networksOf(dialog).click()
      await page.getByRole("option", { name: /IoT/ }).click()
      await page.keyboard.press("Escape")
      await note.waitFor()
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })

      daemon.failListener("nas", { br0: "port_busy", br20: "listener_failed" })
      await tile(page, "NAS SSH").getByRole("button", { name: /2 networks down/ }).waitFor()
      daemon.failListener("socks", { br0: "port_busy", br20: "port_busy" })
      await proxy.getByText("Port in use", { exact: true }).waitFor()
      assert.deepEqual([await proxy.getAttribute("data-warns"), await proxy.getAttribute("data-failed")], [null, "true"])
      assert.match(await page.locator("[data-slot=offline-summary]").innerText(), /1 connection offline/)
      daemon.failListener("socks", {})
      await until(async () => (await proxy.getAttribute("data-failed")) === null, "back on both")
    } finally { await close() }
  })

  for (const [width, locale, theme] of [[360, "en-US", "light"], [360, "ru-RU", "dark"], [320, "ru-RU", "light"]]) {
    test(`fits ${width}px in ${locale}: the tiles, the addresses, the settings and the list of networks`, async () => {
      const long = { ...GUEST, network: "Guests and visitors of the house" }
      seedSlots(stored("socks", "Laptop proxy", { ...PROXY, username: "", interfaces: ["br0", "br20", "br30"] }), stored("nas", "NAS SSH", { ...FORWARD, interfaces: ["br0", "br30"] }))
      daemon.changeHost({ interfaces: [HOME, IOT, long] })
      daemon.failListener("nas", { br30: "interface_down" })
      const { page, close } = await openPage("", { width, height: 780, theme, locale, touch: true })
      const fits = async (what) => {
        await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)))
        assert.deepEqual(await page.evaluate(() => {
          const doc = document.documentElement
          const roots = [...document.querySelectorAll("[data-ingress], [role=dialog]")]
          return [
            ...(doc.scrollWidth > doc.clientWidth ? [`the page is ${doc.scrollWidth}px wide`] : []),
            ...roots.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => `${el.getAttribute("data-slot")} overflows: ${el.scrollWidth} > ${el.clientWidth}`),
            ...roots.flatMap((root) => [...root.querySelectorAll("button")]).filter((el) => { const { left, right } = el.getBoundingClientRect(); return left < -1 || right > doc.clientWidth + 1 }).map((el) => `off screen: ${el.outerHTML.slice(0, 90)}`),
          ]
        }), [], what)
      }
      try {
        const nas = page.locator("[data-tile=nas]")
        await nas.locator("[data-slot=listener-addresses] [data-fault=warn]").waitFor()
        await fits("the tiles")
        await nas.locator("[data-slot=listener-addresses]").tap()
        await page.locator("[data-slot=listener-endpoints]").waitFor()
        await fits("the addresses")
        await page.keyboard.press("Escape")
        await nas.locator("[data-slot=listener-settings]").tap()
        const dialog = page.getByRole("dialog")
        await dialog.locator("[id$='networks-note']").waitFor()
        assert.equal(await dialog.locator("[data-slot=listener-endpoints]").count(), 0)
        await fits("the settings")
        await networksOf(dialog).tap()
        await page.getByRole("option").first().waitFor()
        await fits("the list of networks")
      } finally { await close() }
    })
  }
})

/** Where a finger's press lands on a control: its box, widened to the hit area its `tap` gives it under a finger. */
const hitBox = (control) => control.evaluate((el) => {
  const box = el.getBoundingClientRect()
  const after = getComputedStyle(el, "::after")
  const [w, h] = after.content === "none" ? [box.width, box.height] : [Math.max(box.width, parseFloat(after.width) || 0), Math.max(box.height, parseFloat(after.height) || 0)]
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
  return { left: x - w / 2, right: x + w / 2, top: y - h / 2, bottom: y + h / 2, height: h }
})
const overlaps = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5
/** Whether an element's words all show, unclipped, inside `within`. */
const shows = (el, within) => el.evaluate((node, outer) => {
  const box = node.getBoundingClientRect()
  const frame = outer.getBoundingClientRect()
  return node.scrollWidth <= node.clientWidth + 0.5 && box.left >= frame.left - 0.5 && box.right <= frame.right + 0.5
}, within)

describe("a listener's protocol at a glance", () => {
  const LONG = "very-long-hostname-of-a-backup-target.internal.example.com"
  const seed = () => {
    const at = (i) => new Date(Date.now() + i * 1000).toISOString()
    const listener = (id, name, ingress, i) => [id, { ...slotView(id, 1, { name, exit: { kind: "direct" }, ingress }), createdAt: at(i) }]
    daemon.set({ slots: new Map([
      listener("socks", "Laptop proxy", PROXY, 1),
      listener("quiet", "TV proxy", { ...PROXY, port: 1081, username: "", udp: false }, 2),
      listener("nas", "NAS SSH", FORWARD, 3),
      listener("dns", "DNS", { ...FORWARD, port: 5353, target: "1.1.1.1", targetPort: 53, network: "udp" }, 4),
      listener("backup", "Backup", { ...FORWARD, port: 2223, target: LONG, targetPort: 8443, network: "tcp,udp" }, 5),
    ]), passwords: new Map([["socks", "s3cret"]]) })
  }
  const card = (page, id) => page.locator(`[data-tile=${id}]`)

  test("a tile notes its protocol only off its kind's default, quiet beside its copyable address, its target port always in view", async () => {
    for (const { width, locale, off } of [{ width: 1440, locale: "en-US", off: "UDP off" }, { width: 320, locale: "ru-RU", off: "UDP выкл." }]) {
      seed()
      const { page, close } = await openPage("", { width, height: 900, touch: width < 768, locale })
      try {
        await card(page, "backup").waitFor()
        const proxy = card(page, "socks")
        assert.equal(await proxy.locator("[data-slot=listener-protocol]").count(), 0, "HTTP + SOCKS5 with UDP says nothing")
        assert.equal(await proxy.locator("[data-slot=listener-target]").count(), 0)
        assert.equal((await card(page, "quiet").locator("[data-slot=listener-protocol]").innerText()).trim(), off)
        const target = (id) => card(page, id).locator("[data-slot=listener-target]").textContent()
        const protocol = (id) => card(page, id).locator("[data-slot=listener-protocol]")
        assert.equal(await target("nas"), "192.168.1.20:22")
        assert.equal(await protocol("nas").count(), 0, "TCP is the default")
        assert.equal(await target("dns"), "1.1.1.1:53")
        assert.equal(await protocol("dns").innerText(), "UDP")
        assert.equal(await protocol("backup").innerText(), "TCP+UDP")
        assert.equal(await target("backup"), LONG + ":8443")
        const backup = card(page, "backup")
        const [arrow, destination] = await Promise.all([
          backup.locator("[data-slot=listener-arrow]").boundingBox(),
          backup.locator("[data-slot=listener-target] > :first-child").boundingBox(),
        ])
        assert.ok(arrow.x + arrow.width <= destination.x, "a long hostname stays on the far side of the arrow")
        assert.ok(await shows(backup.locator("[data-slot=listener-target] > :last-child"), await backup.elementHandle()), "a long target keeps its port in view")

        const address = proxy.locator("[data-slot=listener-endpoint] button").first()
        const exit = proxy.getByRole("combobox").first()
        const [type, exitType] = await Promise.all([address, exit].map((el) => el.evaluate((n) => [parseFloat(getComputedStyle(n).fontSize), getComputedStyle(n).fontWeight])))
        assert.ok(type[0] <= exitType[0] && type[1] === "400", `the address is no louder than its Exit: ${type} vs ${exitType}`)
        assert.equal(await address.innerText(), BR0.address + ":1080")

        if (width < 768) {
          for (const id of ["socks", "nas", "backup"]) {
            const c = await hitBox(card(page, id).getByRole("button", { name: /^(Copy|Копировать)/ }))
            for (const other of await card(page, id).locator("[data-slot=tile-header] button, [role=combobox]").all()) {
              assert.ok(!overlaps(c, await hitBox(other)), `${id}: Copy's touch area stays clear of ${await other.getAttribute("aria-label")}`)
            }
          }
          assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll")
        }
      } finally { await close() }
    }
  })

  test("a 17rem forward keeps both five-digit ports clear of the arrow and protocol", async () => {
    seed()
    daemon.changeHost({ interfaces: [{ ...BR0, address: "204.244.244.244" }] })
    const ingress = { ...daemon.slot("backup").ingress, port: 44445, targetPort: 44444 }
    daemon.changeSlot("backup", { ingress })
    const { page, close } = await openPage("", { width: 304, touch: true })
    try {
      const row = card(page, "backup").locator("[data-slot=tile-scope]")
      await row.waitFor()
      await page.evaluate(() => document.fonts.ready)
      for (const target of [LONG, "204.244.244.244"]) {
        daemon.changeSlot("backup", { ingress: { ...ingress, target } })
        const destination = row.locator("[data-slot=listener-target]")
        await until(async () => await destination.textContent() === target + ":44444", "the new destination")
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
        const [listen, arrow, port, protocol] = await Promise.all([
          row.getByRole("button", { name: /^Copy/ }), row.locator("[data-slot=listener-arrow]"), destination.locator(":scope > :last-child"), row.locator("[data-slot=listener-protocol]"),
        ].map((el) => el.boundingBox()))
        assert.equal((await row.boundingBox()).height, 28)
        assert.ok(listen.x + listen.width <= arrow.x + 2 && arrow.x + arrow.width <= port.x)
        assert.ok(port.x + port.width <= protocol.x && protocol.x + protocol.width <= 304 - 16)
        assert.ok((await cardWords(destination)).endsWith(target + ":44444"), "its card holds the whole of it")
      }
    } finally { await close() }
  })

  test("a tile keeps its listening address and target during a save or fault", async () => {
    seed()
    daemon.changeSlot("dns", { runtime: { ...daemon.slot("dns").runtime, errorCode: "port_busy" } })
    const { page, close } = await open("")
    try {
      const dns = card(page, "dns")
      await dns.getByText("Port in use", { exact: true }).waitFor()
      assert.equal(await dns.locator("[data-slot=listener-target]").textContent(), "1.1.1.1:53")
      assert.equal(await dns.locator("[data-slot=listener-protocol]").innerText(), "UDP")
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/nas", async (route) => { if (route.request().method() === "PUT") await held; await route.fallback() })
      const dialog = await settingsOf(page, "NAS SSH")
      await dialog.getByLabel("Port", { exact: true }).fill("2230")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      const nas = card(page, "nas")
      await nas.locator("[data-slot=slot-line]").getByText("Saving…", { exact: true }).waitFor()
      assert.equal(await nas.locator("[data-slot=listener-target]").count(), 1, "the target stays while saving")
      release()
      await dialog.waitFor({ state: "detached" })
    } finally { await close() }
  })

  test("at enlarged text the address, interface and ports stay readable on a narrow phone", async () => {
    seed()
    const { page, close } = await openPage("", { width: 320, height: 740, touch: true, locale: "ru-RU" })
    try {
      await card(page, "nas").waitFor()
      await page.evaluate(() => { document.documentElement.style.fontSize = "150%" })
      const forward = card(page, "nas")
      const [listen, arrow, dest] = await Promise.all([
        forward.getByRole("button", { name: /^Копировать/ }).boundingBox(),
        forward.locator("[data-slot=listener-arrow]").boundingBox(),
        forward.locator("[data-slot=listener-target]").boundingBox(),
      ])
      assert.ok(listen.y + listen.height <= arrow.y && arrow.y + arrow.height <= dest.y, "addresses stack when they no longer fit")
      const tileBox = await forward.boundingBox()
      assert.ok(Math.abs(arrow.x + arrow.width / 2 - tileBox.x - tileBox.width / 2) < 0.6)
      for (const id of ["nas", "socks"]) {
        const tile = card(page, id)
        const address = tile.locator("[data-slot=listener-endpoint] button").first()
        assert.ok(await address.evaluate((e) => e.scrollWidth <= e.clientWidth), "the listening port stays visible at the end of the address")
        await tile.locator("[data-slot=listener-settings]").tap()
        const dialog = page.getByRole("dialog")
        await dialog.waitFor()
        await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)))
        assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth), "the dialog needs no horizontal scroll")
        assert.ok(await dialog.locator("[data-slot=networks-value]").evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight), "the chosen network and its subnet fit")
        const title = await dialog.getByRole("heading").evaluate((el) => {
          const range = document.createRange()
          range.selectNodeContents(el)
          return range.getBoundingClientRect().right
        })
        const closeButton = dialog.getByRole("button", { name: "Закрыть", exact: true })
        assert.ok(title <= (await closeButton.boundingBox()).x, "the title stops before Close")
        if (id === "nas") {
          const targetPort = dialog.getByLabel("Порт цели", { exact: true })
          const before = await targetPort.inputValue()
          await targetPort.fill("65535")
          const protocols = dialog.getByRole("toolbar", { name: "Протокол" })
          const udp = protocols.getByRole("button", { name: "UDP" })
          await udp.tap()
          assert.equal(await protocols.getByRole("button", { pressed: true }).count(), 2)
          assert.equal(await targetPort.inputValue(), "65535")
          assert.ok(await targetPort.evaluate((e) => e.scrollWidth <= e.clientWidth + 1), "all five digits remain visible with both protocols on")
          assert.ok(!overlaps(await hitBox(udp), await hitBox(protocols.getByRole("button", { name: "TCP" }))), "each protocol has its own touch area")
          await udp.tap()
          await targetPort.fill(before)
        }
        await closeButton.click()
        await dialog.waitFor({ state: "detached" })
      }
    } finally { await close() }
  })

  test("two toggles keep at least one protocol, save both in either order and restore them on edit", async () => {
    seed()
    const { page, close } = await openPage("")
    try {
      const dialog = page.getByRole("dialog")
      const group = dialog.getByRole("toolbar", { name: "Protocol", exact: true })
      const tcp = group.getByRole("button", { name: "TCP", exact: true })
      const udp = group.getByRole("button", { name: "UDP", exact: true })
      const openDNS = async () => {
        await card(page, "dns").locator("[data-slot=listener-settings]").click()
        await tcp.waitFor()
      }
      const both = async (a, b) => assert.deepEqual(
        await group.getByRole("button").evaluateAll((els) => els.map((e) => e.getAttribute("aria-pressed") === "true")), [a, b])
      const save = async (expected) => {
        await dialog.getByRole("button", { name: "Save", exact: true }).click()
        await dialog.waitFor({ state: "detached" })
        assert.equal(daemon.slot("dns").ingress.network, expected)
      }

      await openDNS()
      await both(false, true)
      await udp.click()
      await both(false, true)
      await tcp.click()
      await both(true, true)
      await save("tcp,udp")
      await openDNS()
      await both(true, true)
      await tcp.focus()
      await page.keyboard.press("ArrowRight")
      await until(() => udp.evaluate((e) => e === document.activeElement), "Right moves focus from TCP to UDP")
      await page.keyboard.press("Space")
      await both(true, false)
      await page.keyboard.press("Escape")
      await page.getByRole("alertdialog").getByRole("button", { name: "Keep editing" }).click()
      await until(() => udp.evaluate((e) => e === document.activeElement), "Keep editing returns to UDP")
      await tcp.click()
      await both(true, false)
      await save("tcp")
      await openDNS()
      await udp.click()
      await both(true, true)
      await save("tcp,udp")
      await openDNS()
      await tcp.click()
      await save("udp")
    } finally { await close() }
  })

  test("the UDP toggle joins Port on a proxy, and a forward aligns both port controls edge to edge", async () => {
    for (const { width, locale, port, targetPort, protocol } of [
      { width: 1440, locale: "en-US", port: "Port", targetPort: "Target port", protocol: "Protocol" },
      { width: 390, locale: "en-US", port: "Port", targetPort: "Target port", protocol: "Protocol" },
      { width: 320, locale: "ru-RU", port: "Порт", targetPort: "Порт цели", protocol: "Протокол" },
    ]) {
      seed()
      const touch = width < 768
      const { page, close } = await openPage("", { width, height: 800, touch, locale })
      try {
        const opened = async (id) => {
          await card(page, id).locator("[data-slot=listener-settings]").click()
          const dialog = page.getByRole("dialog")
          await dialog.waitFor()
          await page.evaluate(() => Promise.allSettled(document.getAnimations().map((a) => a.finished)))
          return dialog
        }
        const proxy = await opened("socks")
        const udp = proxy.getByRole("button", { name: "UDP", exact: true })
        assert.match(await udp.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby"))?.textContent ?? ""), /SOCKS5/, "the UDP toggle says what it carries")
        assert.equal(await proxy.getByText(/Both on one TCP port|Оба на одном порту/).count(), 0, "no panel of its own")
        const portBox = await proxy.getByLabel(port, { exact: true }).boundingBox()
        const udpBox = await udp.boundingBox()
        assert.ok(Math.abs(udpBox.x - portBox.x - portBox.width) < 0.5 && Math.abs(udpBox.y - portBox.y) < 0.5 &&
          Math.abs(udpBox.height - portBox.height) < 0.5, `${width}: UDP and Port share an edge`)
        assert.equal(await udp.getAttribute("aria-pressed"), "true")
        assert.ok(udpBox.width >= 44)
        if (touch) assert.ok(!overlaps(await hitBox(udp), await hitBox(proxy.getByLabel(port, { exact: true }))), "UDP's touch area stays clear of Port")
        await udp.click()
        assert.equal(await udp.getAttribute("aria-pressed"), "false")
        await page.keyboard.press("Escape")
        const leave = page.getByRole("alertdialog")
        if (await leave.count()) await leave.getByRole("button").last().click()
        await proxy.waitFor({ state: "detached" })

        const forward = await opened("dns")
        const group = forward.getByRole("toolbar", { name: protocol, exact: true })
        assert.equal(await group.getByRole("button", { name: "UDP", exact: true }).getAttribute("aria-pressed"), "true")
        const input = forward.getByLabel(targetPort, { exact: true })
        const [inBox, groupBox] = [await input.boundingBox(), await group.boundingBox()]
        const listen = await forward.getByLabel(port, { exact: true }).boundingBox()
        assert.ok(Math.abs(listen.x - inBox.x) < 0.5 && Math.abs(listen.x + listen.width - groupBox.x - groupBox.width) < 0.5,
          `${width}: Port lines up with Target port including both protocol buttons`)
        const dialogBox = await forward.boundingBox()
        assert.ok(groupBox.x + groupBox.width <= dialogBox.x + dialogBox.width && inBox.width >= 60, `${width}: both fit the dialog`)
        assert.ok(Math.abs(groupBox.x - (inBox.x + inBox.width)) < 0.5 && Math.abs(groupBox.y - inBox.y) < 0.5 && Math.abs(groupBox.height - inBox.height) < 0.5,
          `${width}: Target port and the protocol buttons share an edge`)
        if (touch) {
          const items = await Promise.all((await group.getByRole("button").all()).map(hitBox))
          for (const item of items) assert.ok(!overlaps(item, await hitBox(input)), "the protocol's touch areas stay clear of Target port")
        }
        await input.fill("0")
        await forward.getByText(/1 .* 65535/).waitFor()
        assert.equal(await input.getAttribute("aria-invalid"), "true", "the error stays the port's")
        assert.equal(await forward.evaluate((el) => el.scrollWidth <= el.clientWidth), true, "no sideways scroll in the dialog")
      } finally { await close() }
    }
  })
})

test("an update keeping Xray warns that the daemon's LAN connections close", async () => {
  seedListeners()
  const at = new Date().toISOString()
  daemon.set({ latest: "v0.2.0", update: { startedAt: at, check: { at, failure: null }, found: { version: "v0.2.0", restartsCore: false }, running: null, pressedAt: null, last: null } })
  const { page, close } = await open("settings")
  try {
    await page.locator("[data-slot=update-line]").getByRole("button", { name: "Update", exact: true }).click()
    const ask = page.getByRole("alertdialog", { name: "Update to v0.2.0?" })
    await ask.getByText(/Networks, proxies, and port forwards will reconnect/).waitFor()
    await ask.getByRole("button", { name: "Cancel" }).click()
    assert.equal(requests("POST", "api/update").length, 0)
  } finally {
    await close()
  }
})

for (const touch of [false, true]) {
  test(`Add connection opens matching dialogs with aligned fields (${touch ? "touch" : "mouse"})`, async () => {
    const { page, close } = await openPage("", { width: touch ? 768 : 1280, height: 900, touch })
    try {
      for (const kind of ["Proxy", "Port forward", "VPN Client", "UniFi OS"]) {
        await chooseConnection(page, kind)
        const dialog = page.getByRole("dialog")
        await dialog.waitFor()
        await dialog.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
        const exit = dialog.getByRole("combobox", { name: /^Exit/ })
        await exit.waitFor()
        if (kind !== "UniFi OS") {
          const name = dialog.getByRole("textbox", { name: "Name", exact: true })
          const aligned = async (left, right) => {
            const [a, b] = await Promise.all([left.boundingBox(), right.boundingBox()])
            assert.ok(a.x < b.x && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.height - b.height) < 0.5,
              `${kind} · ${JSON.stringify([a, b])}`)
          }
          await aligned(name, exit)
          await aligned(dialog.getByText("Name", { exact: true }), dialog.getByText("Exit", { exact: true }))
          const offered = await name.inputValue()
          await name.fill("EU")
          await dialog.getByText("Name in use", { exact: true }).waitFor()
          await aligned(name, exit)
          await name.fill(offered)
        }
        await dialog.getByRole("button", { name: "Create", exact: true }).waitFor()
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
        await dialog.waitFor({ state: "detached" })
        await until(() => addConnection(page).evaluate((el) => document.activeElement === el), "focus returns to Add")
      }
      assert.equal(creates().length, 0)
    } finally { await close() }
  })
}
