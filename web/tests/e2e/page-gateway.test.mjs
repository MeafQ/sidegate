// The page end to end against the fake daemon: the Gateway services exit, turned on from the board's Add box, pinned on the
// Dashboard apart from the VPN Clients, its Exit any but Block for good or a while, its apps saved from its settings without its
// Exit, UniFi OS's restart and drop-in on its tile, a delete that repoints it, and Turn off.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, slotView } from "./fake-daemon.mjs"
import { addSlot, board, daemon, open as openPage, opened, requests, servePage, tile, toast, until } from "./page-harness.mjs"

servePage()

/** Every check reads the page's English words. */
const open = (path) => openPage(path, { locale: "en-US" })

const HOUR = 3_600_000
const TITLE = "Gateway services"
const among = (...values) => ({ not: false, values })
const AURORA = { kind: "group", group: "all-aurora" }
const DIRECT = { kind: "direct" }
const NONE = { protect: false, drive: false, access: false, talk: false, connect: false }
/** The exit on `exit`, taking `scope`, with the gateway's apps, drop-in and restart as `host` says. */
const seedGateway = ({ exit = AURORA, scope = NONE, revert = null, ...host } = {}) =>
  daemon.setGateway({ row: { ...slotView("gateway", 1, { name: TITLE, exit, revert }), scope }, ...host })

const gatewayTile = (page) => tile(page, TITLE)
const exitOf = (page) => gatewayTile(page).getByRole("combobox", { name: `Exit of ${TITLE}` })
const addGateway = (page) => board(page).getByRole("button", { name: "Add Gateway services", exact: true })
const newCard = (page) => board(page).getByRole("group", { name: "New Gateway services", exact: true })
const settingsOf = async (page) => {
  await gatewayTile(page).getByRole("button", { name: "Gateway settings", exact: true }).click()
  const popover = page.locator("[data-slot=gateway-settings]")
  await popover.waitFor()
  return popover
}
const line = (page) => gatewayTile(page).locator("[data-slot=slot-line]")
const puts = () => requests("PUT", "api/gateway")
const patches = () => requests("PATCH", "api/gateway").map((r) => JSON.parse(r.body))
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
  test("at UniFi's limit the Add box offers Gateway services alone; its card turns it on with an Exit and an app, pinned first, and the box goes", async () => {
    daemon.set({ vpnClients: { known: true, limit: 8, foreign: Array.from({ length: 7 }, (_, i) => ({ id: `n${i}`, name: `Office ${i}`, enabled: true })) } })
    const { page, close } = await open("")
    try {
      await addGateway(page).waitFor()
      assert.equal(await addSlot(page).count(), 0, "seven of UniFi's and EU fill its eight")
      await page.getByText("8 of 8", { exact: false }).waitFor()
      await addGateway(page).click()
      const card = newCard(page)
      await card.waitFor()
      assert.match(await card.innerText(), /UniFi OS/)
      assert.equal(await card.getByRole("checkbox", { name: "Protect" }).getAttribute("aria-checked"), "false", "no app until ticked")
      assert.equal(await card.getByRole("checkbox", { name: "Access" }).count(), 1)
      assert.equal(await card.getByRole("checkbox", { name: "Drive" }).count(), 0, "only the apps installed")
      await card.getByRole("combobox", { name: `Exit of ${TITLE}` }).click()
      const menu = opened(page)
      await menu.locator("[cmdk-list]").waitFor()
      const offered = await options(menu)
      assert.ok(offered.includes("direct"), "Direct is offered")
      assert.ok(!offered.includes("block"), "never bare Block")
      await menu.locator('[cmdk-item][data-value="group:all-aurora"]').click()
      await menu.waitFor({ state: "detached" })
      await card.getByRole("checkbox", { name: "Protect" }).click()
      await card.getByRole("button", { name: "Create", exact: true }).click()
      await gatewayTile(page).waitFor()
      const [on] = puts()
      assert.equal(on.ifNoneMatch, "*")
      assert.deepEqual(JSON.parse(on.body), { enabled: true, exit: AURORA, scope: { ...NONE, protect: true } })

      const tiles = board(page).locator(":scope > li > [role=group]")
      assert.equal(await tiles.first().getAttribute("aria-label"), TITLE, "pinned first")
      await newCard(page).waitFor({ state: "detached" })
      assert.equal(await addGateway(page).count(), 0, "on, nothing is left to add")
      await line(page).getByText("Restart required", { exact: true }).waitFor()
      assert.doesNotMatch(await gatewayTile(page).innerText(), /VPN Client|Unrouted|wgclt|Re-apply/, "UniFi OS routed, its restart owed")
      assert.equal(await gatewayTile(page).getByRole("button", { name: /^Delete|^Rename/ }).count(), 0, "no delete, no name to change")
    } finally {
      await close()
    }
  })

  test("with room for a client the Add box holds both; Escape takes the card back, and a gateway with no app installed lists none", async () => {
    daemon.setGateway({ available: NONE })
    const { page, close } = await open("")
    try {
      await addSlot(page).waitFor()
      await addGateway(page).click()
      const card = newCard(page)
      await card.waitFor()
      assert.equal(await card.getByRole("checkbox").count(), 0, "no app row")
      assert.doesNotMatch(await card.innerText(), /UniFi OS/)
      await page.keyboard.press("Escape")
      await card.waitFor({ state: "detached" })
      await until(async () => await addGateway(page).evaluate((el) => el === document.activeElement), "the keys back on the strip")
      assert.equal(puts().length, 0, "nothing sent")
      await addSlot(page).waitFor()
    } finally {
      await close()
    }
  })

  test("its Exit is switched on the tile for good or for a while, by PATCH, and Block is never offered; with nothing up it says it goes direct via WAN", async () => {
    seedGateway()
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

  test("its settings list UniFi OS & Network always, and each app installed or still taken: a box saves at once without the Exit, keeping a timed switch", async () => {
    seedGateway({ exit: DIRECT, revert: { exit: AURORA, at: new Date(Date.now() + 4 * HOUR).toISOString() }, scope: { ...NONE, drive: true }, placed: true, live: true })
    const { page, close } = await open("")
    try {
      const popover = await settingsOf(page)
      const words = await popover.innerText()
      assert.match(words, /UniFi OS & Network/)
      assert.match(words, /Cloud portal, remote access, updates/)
      await popover.getByText("Active", { exact: true }).waitFor()
      const boxes = popover.getByRole("checkbox")
      assert.deepEqual(await boxes.evaluateAll((els) => els.map((e) => [e.labels[0]?.textContent, e.getAttribute("aria-checked")])),
        [["Protect", "false"], ["Drive", "true"], ["Access", "false"]], "installed, and Drive still taken")

      await popover.getByRole("checkbox", { name: "Access" }).click()
      await until(() => daemon.gateway().row.scope.access, "Access saved")
      const [save] = puts()
      assert.equal(save.ifMatch, '"1"')
      assert.deepEqual(JSON.parse(save.body), { enabled: true, scope: { ...NONE, drive: true, access: true } }, "no Exit")
      assert.deepEqual(daemon.gateway().row.revert?.exit, AURORA, "the timed switch holds")

      await until(async () => (await popover.getByRole("checkbox", { name: "Access" }).getAttribute("aria-checked")) === "true", "Access ticked")
      await popover.getByRole("checkbox", { name: "Drive" }).click()
      await until(() => daemon.gateway().row.scope.drive === false, "Drive let go")
      await popover.getByRole("checkbox", { name: "Drive" }).waitFor({ state: "detached" })
      await gatewayTile(page).locator("[data-slot=timer-segment]").waitFor()
    } finally {
      await close()
    }
  })

  test("an app's box with no answer for 30 s says so with Retry in the settings while they are open, and the toast says it once they close", async () => {
    seedGateway({ placed: true, live: true })
    const { page, close } = await openPage("", { locale: "en-US", clock: true })
    try {
      let down = true
      const lost = []
      await page.route("**/api/gateway", (r) => {
        if (r.request().method() !== "PUT" || !down) return r.continue()
        lost.push(r.request().headers()["idempotency-key"])
        return r.abort()
      })
      const popover = await settingsOf(page)
      const access = popover.getByRole("checkbox", { name: "Access" })
      await access.click()
      await until(() => lost.length > 0 && access.getAttribute("aria-disabled"), "the write out")
      await page.clock.fastForward(31_000)
      await popover.getByText("Request timed out", { exact: true }).waitFor()
      const said = toast(page, "timed out")
      assert.equal(await said.count(), 0, "the settings say it, and no toast does")

      await page.keyboard.press("Escape")
      await popover.waitFor({ state: "detached" })
      await said.waitFor()
      down = false
      await said.getByRole("button", { name: "Retry" }).click()
      await until(() => daemon.gateway().row.scope.access, "Access saved by the toast's Retry")
      assert.deepEqual(puts().map((r) => r.idempotencyKey), [lost[0]], "Retry sends the same write under its key")
    } finally {
      await close()
    }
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
      assert.equal(requests("POST", "api/gateway/restart-os").length, 0, "asks first")
      await dialog.getByRole("button", { name: "Restart", exact: true }).click()
      await toast(page, "Restart UniFi OS").getByText(/Restarting/).waitFor()
      await line(page).getByRole("button", { name: "Restart", exact: true }).waitFor({ state: "detached" })
      assert.equal(await gatewayTile(page).getAttribute("data-warns"), null)
      const [restart] = requests("POST", "api/gateway/restart-os")
      assert.equal(restart.idempotencyKey, null, "a bare press")
      assert.equal(restart.body, "")
      const popover = await settingsOf(page)
      await popover.getByText("Active", { exact: true }).waitFor()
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
      await line(page).getByText("Restart required", { exact: true }).waitFor()
      const [reapply] = puts()
      assert.equal(reapply.ifMatch, '"1"')
      assert.deepEqual(JSON.parse(reapply.body), { enabled: true })
      assert.deepEqual(daemon.gateway().row.revert?.exit, AURORA, "the timed switch holds")
      assert.deepEqual(daemon.gateway().row.scope, { ...NONE, protect: true }, "its apps hold")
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
      assert.match(await ask.innerText(), /direct via WAN again/)
      await ask.getByRole("button", { name: "Turn off", exact: true }).click()
      await gatewayTile(page).waitFor({ state: "detached" })
      const off = puts().at(-1)
      assert.deepEqual(JSON.parse(off.body), { enabled: false })
      assert.equal(off.ifMatch, '"2"')
      assert.equal(daemon.gateway().row, null)
      assert.equal(await toast(page, "Gateway services").count(), 0, "nothing to say")
    } finally {
      await close()
    }
  })
})
