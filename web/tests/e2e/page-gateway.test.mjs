// The page end to end against the fake daemon: the Gateway services exit, turned on from the board's Add menu, on the
// Dashboard apart from the VPN Clients, its Exit any but Block for good or a while, its apps saved from its settings without its
// Exit, UniFi OS's restart and drop-in on its tile, a delete that repoints it, and Turn off.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { seedDemo } from "./demo-seed.mjs"
import { gatewayRow, groupView } from "./fake-daemon.mjs"
import { addConnection, board, connectionKind, daemon, open as openPage, opened, pressOver, requests, servePage, tile, toast, until } from "./page-harness.mjs"

servePage()

/** Every check reads the page's English words. */
const open = (path) => openPage(path, { locale: "en-US" })

const HOUR = 3_600_000
const TITLE = "UniFi OS"
const among = (...values) => ({ not: false, values })
const AURORA = { kind: "group", group: "all-aurora" }
const DIRECT = { kind: "direct" }
const NONE = { protect: false, drive: false, access: false, talk: false, connect: false }
/** The exit on `exit`, taking `scope`, with the gateway's apps, drop-in and restart as `host` says. */
const seedGateway = ({ exit = AURORA, scope = NONE, revert = null, ...host } = {}) =>
  daemon.setGateway({ row: gatewayRow(1, exit, scope, { name: TITLE, revert }), ...host })

const gatewayTile = (page) => tile(page, TITLE)
const exitOf = (page) => gatewayTile(page).getByRole("combobox", { name: `Exit of ${TITLE}` })
const addGateway = (page) => connectionKind(page, /UniFi OS/)
const newDialog = (page) => page.getByRole("dialog", { name: "New UniFi OS client", exact: true })
const settingsOf = async (page) => {
  await gatewayTile(page).getByRole("button", { name: "UniFi OS settings", exact: true }).click()
  const settings = page.getByRole("dialog", { name: "UniFi OS settings" })
  await settings.waitFor()
  return settings
}
const line = (page) => gatewayTile(page).locator("[data-slot=slot-line]")
const puts = () => requests("PUT", "api/slots/gateway")
const patches = () => requests("PATCH", "api/slots/gateway").map((r) => JSON.parse(r.body))
const options = (menu) => menu.locator("[cmdk-item]").evaluateAll((items) => items.map((i) => i.getAttribute("data-value")))

/** Opens the tile's Exit menu, picks a hold unless Always, and picks `value`. */
async function pick(page, value, hold = "Always") {
  await exitOf(page).click()
  const menu = opened(page)
  await menu.locator("[cmdk-list]").waitFor()
  if (hold !== "Always") await menu.getByRole("radiogroup", { name: "Switch for" }).getByRole("radio", { name: hold, exact: true }).click()
  await menu.locator(`[cmdk-item][data-value="${value}"]`).click()
  await menu.waitFor({ state: "detached" })
}

describe("Gateway services", () => {
  test("creating UniFi OS from a filtered phone board reveals and focuses its last tile", async () => {
    seedDemo(daemon, { gateway: false })
    const { page, close } = await openPage("", { width: 360, height: 800, touch: true })
    try {
      await page.getByRole("button", { name: "Proxies 1" }).tap()
      await addConnection(page).tap()
      await addGateway(page).tap()
      await newDialog(page).getByRole("button", { name: "Create", exact: true }).tap()
      await page.getByRole("button", { name: "All 11", pressed: true }).waitFor()
      assert.equal(await gatewayTile(page).locator("[data-slot=tile-scope]").innerText(), "System")
      await until(() => gatewayTile(page).evaluate((el) => el === document.activeElement && el.getBoundingClientRect().bottom <= innerHeight),
        "the gateway is focused and visible")
    } finally { await close() }
  })

  test("with no source to start on, Create marks the Exit, and a pick clears it", async () => {
    daemon.set({ sources: new Map(), groups: new Map(), catalogue: [], slots: new Map() })
    const { page, close } = await open("")
    try {
      await addConnection(page).click()
      await addGateway(page).click()
      const dialog = newDialog(page)
      const exit = dialog.getByRole("combobox", { name: "Exit", exact: true })
      assert.equal(await dialog.getByRole("alert").count(), 0)
      await pressOver(dialog.getByRole("button", { name: "Create", exact: true }), exit)
      assert.equal(await dialog.getByRole("alert").innerText(), "Required")
      await exit.click()
      await opened(page).locator('[cmdk-item][data-value="direct"]').click()
      assert.equal(await dialog.getByRole("alert").count(), 0)
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await gatewayTile(page).waitFor()
    } finally { await close() }
  })

  test("at 150% on a phone the edge of UniFi OS settings opens settings, never Turn off", async () => {
    seedGateway()
    const { page, close } = await openPage("", { width: 390, height: 844, touch: true })
    try {
      await page.evaluate(() => { document.documentElement.style.fontSize = "150%" })
      const settings = gatewayTile(page).getByRole("button", { name: "UniFi OS settings", exact: true })
      await settings.waitFor()
      await page.evaluate(() => document.fonts.ready)
      const edge = await settings.evaluate((el) => ({ x: el.clientWidth - 2, y: el.clientHeight / 2 }))
      await settings.tap({ position: edge })
      await page.locator("[data-slot=gateway-settings]").waitFor()
      assert.equal(await page.getByRole("alertdialog").count(), 0)
    } finally {
      await close()
    }
  })

  test("at UniFi's limit Add still offers Gateway services, which can be turned on once and follows the VPN Clients", async () => {
    daemon.set({ vpnClients: { known: true, limit: 8, foreign: Array.from({ length: 7 }, (_, i) => ({ id: `n${i}`, name: `Office ${i}`, enabled: true })) } })
    const { page, close } = await open("")
    try {
      await addConnection(page).click()
      assert.equal(await connectionKind(page, /VPN Client/).isDisabled(), true, "seven of UniFi's and EU fill its eight")
      await page.getByRole("menu").getByText(/8 of 8/).first().waitFor()
      await addGateway(page).click()
      const dialog = newDialog(page)
      await dialog.waitFor()
      assert.match(await dialog.innerText(), /UniFi OS/)
      assert.equal(await dialog.getByRole("checkbox", { name: "Protect" }).getAttribute("aria-checked"), "false", "no app until ticked")
      assert.equal(await dialog.getByRole("checkbox", { name: "Access" }).count(), 1)
      assert.equal(await dialog.getByRole("checkbox", { name: "Drive" }).count(), 0, "only the apps installed")
      await dialog.getByRole("combobox", { name: "Exit", exact: true }).click()
      const menu = opened(page)
      await menu.locator("[cmdk-list]").waitFor()
      const offered = await options(menu)
      assert.ok(offered.includes("direct"), "Direct is offered")
      assert.ok(!offered.includes("block"), "never bare Block")
      await menu.locator('[cmdk-item][data-value="group:all-aurora"]').click()
      await menu.waitFor({ state: "detached" })
      await dialog.getByRole("checkbox", { name: "Protect" }).click()
      await dialog.getByRole("button", { name: "Create", exact: true }).click()
      await gatewayTile(page).waitFor()
      assert.equal(await gatewayTile(page).locator("[data-slot=tile-scope]").innerText(), "System · Protect")
      const [on] = puts()
      assert.equal(on.ifNoneMatch, "*")
      assert.deepEqual(JSON.parse(on.body), { enabled: true, exit: AURORA, scope: { ...NONE, protect: true } })

      const tiles = board(page).locator(":scope > li > [role=group]")
      assert.equal(await tiles.last().getAttribute("aria-label"), TITLE, "last in the Add menu and on the board")
      await newDialog(page).waitFor({ state: "detached" })
      await addConnection(page).click()
      assert.equal(await addGateway(page).isDisabled(), true, "cannot create a second UniFi OS connection")
      await page.keyboard.press("Escape")
      await line(page).getByText("Restart required", { exact: true }).waitFor()
      assert.doesNotMatch(await gatewayTile(page).innerText(), /VPN Client|Unrouted|wgclt|Re-apply/, "UniFi OS routed, its restart owed")
      assert.equal(await gatewayTile(page).getByRole("button", { name: /^Delete|^Rename/ }).count(), 0, "no delete, no name to change")
    } finally {
      await close()
    }
  })

  test("with room for a client the Add menu offers both; Escape closes the dialog, and a gateway with no app installed lists none", async () => {
    daemon.setGateway({ available: NONE })
    const { page, close } = await open("")
    try {
      await addConnection(page).click()
      assert.equal(await connectionKind(page, /VPN Client/).isEnabled(), true)
      await addGateway(page).click()
      const dialog = newDialog(page)
      await dialog.waitFor()
      assert.equal(await dialog.getByRole("checkbox").count(), 0, "no app row")
      assert.doesNotMatch(await dialog.innerText(), /Protect|Drive/)
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "detached" })
      await until(async () => await addConnection(page).evaluate((el) => el === document.activeElement), "focus back on Add connection")
      assert.equal(puts().length, 0, "nothing sent")
      await addConnection(page).waitFor()
    } finally {
      await close()
    }
  })

  test("active UniFi OS switches immediately and its timer offers Keep and Revert", async () => {
    seedGateway({ placed: true, live: true })
    const { page, close } = await open("")
    try {
      await pick(page, "direct")
      await until(() => patches().length === 1, "permanent switch without confirmation")
      assert.deepEqual(patches()[0], { kind: "setExit", exit: DIRECT, duration: "always" })
      assert.equal(await page.locator("[data-slot=dialog-content], [data-slot=alert-dialog-content]").count(), 0)
      assert.deepEqual(daemon.gateway().row.exit, DIRECT)
      assert.equal(daemon.gateway().row.revert, null)
      const timer = gatewayTile(page).locator("[data-slot=timer-segment]")
      assert.equal(await timer.count(), 0)

      for (const [hours, action] of [[1, "revertNow"], [24, "keep"]]) {
        await pick(page, "group:all-aurora", `${hours}h`)
        await timer.click()
        assert.deepEqual(patches().at(-1), { kind: "setExit", exit: AURORA, duration: { seconds: hours * 3600 } })
        const card = page.getByRole("dialog", { name: /^Temporary switch/ })
        const keep = card.getByRole("button", { name: /^Keep / })
        const revert = card.getByRole("button", { name: "Revert to Direct" })
        await keep.waitFor()
        await revert.waitFor()
        await (action === "keep" ? keep : revert).click()
        await timer.waitFor({ state: "detached" })
        assert.deepEqual(patches().at(-1), { kind: action })
        assert.deepEqual(daemon.gateway().row.exit, action === "keep" ? AURORA : DIRECT)
        assert.equal(daemon.gateway().row.revert, null)
      }
    } finally {
      await close()
    }
  })

  test("its Exit is switched on the tile for good or for a while, by PATCH, and Block is never offered; with nothing up it says it goes direct via WAN", async () => {
    seedGateway({ placed: true, live: true })
    const { page, close } = await open("")
    try {
      await exitOf(page).click()
      const menu = opened(page)
      await menu.locator("[cmdk-list]").waitFor()
      assert.ok(!(await options(menu)).includes("block"), "no Block")
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })
      await pick(page, "direct", "4h")
      await until(() => patches().length === 1, "the timed switch")
      assert.deepEqual(patches()[0], { kind: "setExit", exit: DIRECT, duration: { seconds: 14_400 } })
      await gatewayTile(page).locator("[data-slot=timer-segment]").waitFor()
      assert.deepEqual(daemon.gateway().row.revert.exit, AURORA)
      await pick(page, "group:all-aurora")
      await until(() => patches().length === 2, "back for good")
      await gatewayTile(page).locator("[data-slot=timer-segment]").waitFor({ state: "detached" })

      daemon.changeGateway({ status: "failed", downReason: "noUsableServer", server: null, appliedServer: null })
      await line(page).getByText("Exit offline · direct via WAN", { exact: true }).waitFor()
      assert.equal(await gatewayTile(page).getAttribute("data-warns"), "true")
      assert.doesNotMatch(await gatewayTile(page).innerText(), /Offline\b(?! ·)|Block/)
    } finally {
      await close()
    }
  })

  test("its settings list UniFi OS & Network always, and each app installed or still taken: Save sends all edits without the Exit, keeping a timed switch", async () => {
    seedGateway({ exit: DIRECT, revert: { exit: AURORA, at: new Date(Date.now() + 4 * HOUR).toISOString() }, scope: { ...NONE, drive: true }, placed: true, live: true })
    const { page, close } = await open("")
    try {
      const settings = await settingsOf(page)
      const words = await settings.innerText()
      assert.match(words, /UniFi OS & Network/)
      assert.match(words, /Cloud portal, remote access, updates/)
      await settings.getByText("Active", { exact: true }).waitFor()
      const boxes = settings.getByRole("checkbox")
      assert.deepEqual(await boxes.evaluateAll((els) => els.map((e) => [e.labels[0]?.textContent, e.getAttribute("aria-checked")])),
        [["Protect", "false"], ["Drive", "true"], ["Access", "false"]], "installed, and Drive still taken")

      await settings.getByRole("checkbox", { name: "Access" }).click()
      await settings.getByRole("checkbox", { name: "Drive" }).click()
      assert.equal(puts().length, 0)
      await settings.getByRole("button", { name: "Save" }).click()
      await settings.waitFor({ state: "detached" })
      assert.equal(puts().length, 1)
      const [save] = puts()
      assert.equal(save.ifMatch, '"1"')
      assert.deepEqual(JSON.parse(save.body), { enabled: true, scope: { ...NONE, access: true } }, "no Exit")
      assert.deepEqual(daemon.gateway().row.revert?.exit, AURORA, "the timed switch holds")

      assert.equal(await gatewayTile(page).locator("[data-slot=tile-scope]").innerText(), "System · Access")
      await gatewayTile(page).locator("[data-slot=timer-segment]").waitFor()
    } finally {
      await close()
    }
  })

  test("an unanswered scope save retries inline under the same key", async () => {
    seedGateway({ placed: true, live: true })
    const { page, close } = await openPage("", { locale: "en-US", clock: true })
    try {
      let down = true
      const lost = []
      await page.route("**/api/slots/gateway", (r) => {
        if (r.request().method() !== "PUT" || !down) return r.continue()
        lost.push(r.request().headers()["idempotency-key"])
        return r.abort()
      })
      const settings = await settingsOf(page)
      const access = settings.getByRole("checkbox", { name: "Access" })
      await access.click()
      await settings.getByRole("button", { name: "Save" }).click()
      await until(() => lost.length > 0 && access.isDisabled(), "the write out")
      await page.clock.fastForward(31_000)
      await settings.getByText("Request timed out", { exact: true }).waitFor()
      const said = toast(page, "timed out")
      assert.equal(await said.count(), 0, "the settings say it, and no toast does")

      down = false
      await settings.getByRole("button", { name: "Retry" }).click()
      await settings.waitFor({ state: "detached" })
      assert.equal(daemon.gateway().row.ingress.scope.access, true)
      assert.deepEqual(puts().map((r) => r.idempotencyKey), [lost[0]], "Retry sends the same write under its key")
    } finally {
      await close()
    }
  })

  test("repairs leave a scope draft open and Cancel asks before discarding it", async () => {
    seedGateway({ placed: false, live: false })
    const { page, close } = await open("")
    try {
      const settings = await settingsOf(page)
      const access = settings.getByRole("checkbox", { name: "Access" })
      await access.click()
      for (const name of ["Re-apply", "Restart"]) {
        await settings.getByRole("button", { name, exact: true }).click()
        await page.getByRole("alertdialog").getByRole("button", { name, exact: true }).click()
        await settings.getByRole("button", { name, exact: true }).waitFor({ state: "detached" })
        assert.equal(await access.isChecked(), true)
        assert.equal(daemon.gateway().row.ingress.scope.access, false)
      }
      await settings.getByRole("button", { name: "Cancel" }).click()
      await page.getByRole("alertdialog").getByRole("button", { name: "Discard", exact: true }).click()
      await settings.waitFor({ state: "detached" })
      assert.equal(await (await settingsOf(page)).getByRole("checkbox", { name: "Access" }).isChecked(), false)
    } finally { await close() }
  })

  test("without apps only a pending repair offers settings, with Close alone", async () => {
    seedGateway({ available: NONE, placed: true, live: false })
    const { page, close } = await open("")
    try {
      const settings = await settingsOf(page)
      assert.equal(await settings.getByRole("button", { name: "Save" }).count(), 0)
      await settings.getByRole("button", { name: "Close", exact: true }).last().click()
      await line(page).getByRole("button", { name: "Restart" }).click()
      await page.getByRole("alertdialog").getByRole("button", { name: "Restart" }).click()
      await gatewayTile(page).getByRole("button", { name: "UniFi OS settings" }).waitFor({ state: "detached" })
    } finally { await close() }
  })

  test("UniFi OS waiting on a restart: the tile turns amber with a short Restart, which asks first, then restarts it", async () => {
    seedGateway({ placed: true, live: false })
    const { page, close } = await open("")
    try {
      await line(page).getByText("Restart required", { exact: true }).waitFor()
      assert.equal(await gatewayTile(page).getAttribute("data-warns"), "true")
      await line(page).getByRole("button", { name: "Restart", exact: true }).click()
      const dialog = page.getByRole("alertdialog")
      assert.match(await dialog.innerText(), /Restart UniFi OS\?/)
      assert.match(await dialog.innerText(), /15–30 seconds/)
      assert.match(await dialog.innerText(), /VPN Clients keep running/)
      assert.equal(requests("POST", "api/host/restart-os").length, 0, "asks first")
      await dialog.getByRole("button", { name: "Restart", exact: true }).click()
      await toast(page, "Restart UniFi OS").getByText(/Restarting/).waitFor()
      await line(page).getByRole("button", { name: "Restart", exact: true }).waitFor({ state: "detached" })
      assert.equal(await gatewayTile(page).getAttribute("data-warns"), null)
      const [restart] = requests("POST", "api/host/restart-os")
      assert.equal(restart.idempotencyKey, null, "a bare press")
      assert.equal(restart.body, "")
      const settings = await settingsOf(page)
      await settings.getByText("Active", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("with its Exit offline and a restart owed, the line says both: direct via WAN, and Restart", async () => {
    seedGateway({ placed: true, live: false })
    daemon.changeGateway({ status: "failed", downReason: "noUsableServer", server: null, appliedServer: null })
    const { page, close } = await open("")
    try {
      await line(page).getByText("Exit offline · direct via WAN", { exact: true }).waitFor()
      await line(page).getByRole("button", { name: "Restart", exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("UniFi OS's drop-in missing: Re-apply sends on alone, no Exit and no apps, which keeps a timed switch", async () => {
    seedGateway({ exit: DIRECT, revert: { exit: AURORA, at: new Date(Date.now() + HOUR).toISOString() }, scope: { ...NONE, protect: true }, placed: false })
    const { page, close } = await open("")
    try {
      await line(page).getByText("Needs re-applying", { exact: true }).waitFor()
      await line(page).getByRole("button", { name: "Re-apply", exact: true }).click()
      assert.equal(puts().length, 0)
      await page.getByRole("alertdialog").getByRole("button", { name: "Re-apply" }).click()
      await line(page).getByText("Restart required", { exact: true }).waitFor()
      const [reapply] = puts()
      assert.equal(reapply.ifMatch, '"1"')
      assert.deepEqual(JSON.parse(reapply.body), { enabled: true })
      assert.deepEqual(daemon.gateway().row.revert?.exit, AURORA, "the timed switch holds")
      assert.deepEqual(daemon.gateway().row.ingress.scope, { ...NONE, protect: true }, "its apps hold")
    } finally {
      await close()
    }
  })

  test("a group's delete lists its timed switch back to the group, whose Keep holds its Exit for good, then Delete takes the group", async () => {
    daemon.set({ groups: new Map([["mine", groupView("mine", 1, { name: "Mine", members: { sources: among(), countries: among(), protocols: among(), include: "", exclude: "", box: "ticked" }, ticked: ["l-ams"] })], ["all-aurora", daemon.group("all-aurora")]]) })
    seedGateway({ exit: DIRECT, revert: { exit: { kind: "group", group: "mine" }, at: new Date(Date.now() + HOUR).toISOString() } })
    const { page, close } = await open("groups/mine")
    try {
      await page.getByRole("button", { name: "Delete Mine" }).click()
      const dialog = page.getByRole("alertdialog")
      const row = dialog.getByRole("region", { name: "Used by" }).getByRole("listitem")
      await row.waitFor()
      assert.match(await row.innerText(), new RegExp(`^${TITLE}\\s*· reverts in`))
      await row.getByRole("button", { name: `Keep Direct on ${TITLE}` }).click()
      await until(() => patches().length === 1, "kept")
      assert.deepEqual(patches()[0], { kind: "keep" })
      await until(() => daemon.gateway().row.revert === null, "no way back")
      await dialog.getByRole("button", { name: "Delete", exact: true }).click()
      await until(() => daemon.group("mine") === undefined, "Mine deleted")
      assert.deepEqual(daemon.gateway().row.exit, DIRECT)
    } finally {
      await close()
    }
  })

  test("a group's delete lists it, repointed in place to any Exit but Block and the group, then Delete takes the group; Turn off asks first", async () => {
    daemon.set({ groups: new Map([["mine", groupView("mine", 1, { name: "Mine", members: { sources: among(), countries: among(), protocols: among(), include: "", exclude: "", box: "ticked" }, ticked: ["l-ams"] })], ["all-aurora", daemon.group("all-aurora")]]) })
    seedGateway({ exit: { kind: "group", group: "mine" } })
    const { page, close } = await open("groups/mine")
    try {
      await page.getByRole("button", { name: "Delete Mine" }).click()
      const dialog = page.getByRole("alertdialog")
      const row = dialog.getByRole("region", { name: "Used by" }).getByRole("listitem")
      await row.waitFor()
      assert.match(await row.innerText(), new RegExp(`^${TITLE}`))
      await row.getByRole("combobox", { name: `Exit of ${TITLE}` }).click()
      const menu = opened(page)
      await menu.locator("[cmdk-list]").waitFor()
      const offered = await options(menu)
      assert.ok(!offered.includes("block"), "never Block")
      assert.ok(!offered.includes("group:mine"), "nor what goes")
      await menu.locator('[cmdk-item][data-value="direct"]').click()
      await until(() => patches().length === 1, "repointed")
      assert.deepEqual(patches()[0], { kind: "setExit", exit: DIRECT, duration: "always" })
      await dialog.getByRole("button", { name: "Delete", exact: true }).click()
      await until(() => daemon.group("mine") === undefined, "Mine deleted")

      await page.goto(daemon.url)
      await gatewayTile(page).getByRole("button", { name: "Turn off", exact: true }).click()
      const ask = page.getByRole("alertdialog")
      assert.match(await ask.innerText(), /direct via WAN/)
      await ask.getByRole("button", { name: "Turn off", exact: true }).click()
      await gatewayTile(page).waitFor({ state: "detached" })
      const off = puts().at(-1)
      assert.deepEqual(JSON.parse(off.body), { enabled: false })
      assert.equal(off.ifMatch, '"2"')
      assert.equal(daemon.gateway().row, null)
      assert.equal(await toast(page, TITLE).count(), 0, "nothing to say")
    } finally {
      await close()
    }
  })
})
