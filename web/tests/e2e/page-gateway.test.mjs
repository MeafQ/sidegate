// The page end to end against the fake daemon: the Gateway services exit, turned on in Settings, pinned on the Dashboard apart
// from the VPN Clients, its Exit any but Block for good or a while, its services saved without its Exit, UniFi OS's restart and
// drop-in, a delete that repoints it, and Turn off.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, slotView } from "./fake-daemon.mjs"
import { board, daemon, nav, open as openPage, opened, requests, servePage, tile, toast, until } from "./page-harness.mjs"

servePage()

/** Every check reads the page's English words. */
const open = (path) => openPage(path, { locale: "en-US" })

const HOUR = 3_600_000
const TITLE = "Gateway services"
const among = (...values) => ({ not: false, values })
const AURORA = { kind: "group", group: "all-aurora" }
const DIRECT = { kind: "direct" }
/** The exit on `exit`, taking `scope`, with the gateway's drop-in and restart as `host` says. */
const seedGateway = ({ exit = AURORA, scope = { apps: true, protect: false, os: false }, revert = null, ...host } = {}) =>
  daemon.setGateway({ row: { ...slotView("gateway", 1, { name: TITLE, exit, revert }), scope }, ...host })

const card = (page) => page.locator("#gateway")
const gatewayTile = (page) => tile(page, TITLE)
const exitOf = (page) => gatewayTile(page).getByRole("combobox", { name: `Exit of ${TITLE}` })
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
  test("turned on in Settings with its Exit and Apps, its tile is pinned first on the board and takes none of UniFi's spots", async () => {
    daemon.set({ vpnClients: { known: true, limit: 8, foreign: Array.from({ length: 7 }, (_, i) => ({ id: `n${i}`, name: `Office ${i}`, enabled: true })) } })
    const { page, close } = await open("settings")
    try {
      await card(page).getByText("Off", { exact: true }).waitFor()
      const apps = card(page).getByRole("switch", { name: "Apps & package updates" })
      assert.equal(await apps.getAttribute("aria-checked"), "true", "Apps on by default where the gateway has it")
      assert.equal(await card(page).getByRole("switch", { name: "Protect" }).getAttribute("aria-checked"), "false")
      assert.match(await card(page).innerText(), /falls back to the WAN instead of being blocked/)
      await card(page).getByRole("combobox", { name: "Exit", exact: true }).click()
      const menu = opened(page)
      await menu.locator("[cmdk-list]").waitFor()
      const offered = await options(menu)
      assert.ok(offered.includes("direct"), "Direct is offered")
      assert.ok(!offered.includes("block"), "never bare Block")
      await menu.locator('[cmdk-item][data-value="group:all-aurora"]').click()
      await menu.waitFor({ state: "detached" })
      await card(page).getByRole("button", { name: "Turn on", exact: true }).click()
      await card(page).getByText("On", { exact: true }).waitFor()
      const [on] = puts()
      assert.equal(on.ifNoneMatch, "*")
      assert.deepEqual(JSON.parse(on.body), { enabled: true, exit: AURORA, scope: { apps: true, protect: false, os: false } })

      await page.goto(daemon.url)
      await gatewayTile(page).waitFor()
      const tiles = board(page).locator(":scope > li > [role=group]")
      assert.equal(await tiles.first().getAttribute("aria-label"), TITLE, "pinned first")
      const words = await gatewayTile(page).innerText()
      assert.match(words, /Apps/)
      assert.doesNotMatch(words, /VPN Client|Unrouted|wgclt/)
      assert.equal(await gatewayTile(page).getByRole("button", { name: /^Delete|^Rename/ }).count(), 0, "no delete, no name to change")
      assert.equal(await board(page).getByRole("button", { name: "Add client", exact: true }).count(), 0, "seven of UniFi's and EU fill its eight")
      await page.getByText("8 of 8", { exact: false }).waitFor()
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
      await gatewayTile(page).getByText("Exit offline · direct via WAN", { exact: true }).waitFor()
      assert.doesNotMatch(await gatewayTile(page).innerText(), /Offline\b(?! ·)|Block/)
    } finally {
      await close()
    }
  })

  test("a save of its services during a timed switch sends them alone, so the switch holds; with none picked Save waits and says to turn it off", async () => {
    seedGateway({ exit: DIRECT, revert: { exit: AURORA, at: new Date(Date.now() + 4 * HOUR).toISOString() } })
    const { page, close } = await open("settings")
    try {
      const protect = card(page).getByRole("switch", { name: "Protect" })
      await protect.click()
      await card(page).getByRole("button", { name: "Save", exact: true }).click()
      await until(() => daemon.gateway().row.scope.protect, "Protect saved")
      const [save] = puts()
      assert.equal(save.ifMatch, '"1"')
      assert.deepEqual(JSON.parse(save.body), { enabled: true, scope: { apps: true, protect: true, os: false } }, "no Exit")
      assert.deepEqual(daemon.gateway().row.revert?.exit, AURORA, "the timed switch holds")

      await card(page).getByRole("switch", { name: "Apps & package updates" }).click()
      await protect.click()
      await card(page).getByText("Choose at least one service, or turn Gateway services off.", { exact: true }).waitFor()
      assert.equal(await card(page).getByRole("button", { name: "Save", exact: true }).isDisabled(), true)
      await card(page).getByRole("button", { name: "Discard", exact: true }).click()

      await page.goto(daemon.url)
      await gatewayTile(page).locator("[data-slot=timer-segment]").waitFor()
      assert.match(await gatewayTile(page).innerText(), /Apps · Protect/)
    } finally {
      await close()
    }
  })

  test("UniFi OS waiting on a restart: the tile's cue leads to Settings, whose Restart UniFi OS asks first, then restarts it", async () => {
    seedGateway({ scope: { apps: true, protect: false, os: true }, placed: true, live: false })
    const { page, close } = await open("")
    try {
      await gatewayTile(page).getByRole("link", { name: "UniFi OS: Restart required" }).click()
      await card(page).getByText("Restart required", { exact: true }).waitFor()
      await card(page).getByRole("button", { name: "Restart UniFi OS", exact: true }).click()
      const dialog = page.getByRole("alertdialog")
      assert.match(await dialog.innerText(), /15–30 seconds/)
      assert.equal(requests("POST", "api/gateway/restart-os").length, 0, "asks first")
      await dialog.getByRole("button", { name: "Restart", exact: true }).click()
      await toast(page, "Restart UniFi OS").getByText(/Restarting/).waitFor()
      await card(page).getByText("Active", { exact: true }).waitFor()
      const [restart] = requests("POST", "api/gateway/restart-os")
      assert.equal(restart.idempotencyKey, null, "a bare press")
      assert.equal(restart.body, "")
    } finally {
      await close()
    }
  })

  test("Turn off ends a draft of its services: the card is off and clean, and leaving asks nothing", async () => {
    seedGateway()
    const { page, close } = await open("settings")
    try {
      await card(page).getByRole("switch", { name: "Protect" }).click()
      await card(page).getByRole("button", { name: "Discard", exact: true }).waitFor()
      await card(page).getByRole("button", { name: "Turn off", exact: true }).click()
      await page.getByRole("alertdialog").getByRole("button", { name: "Turn off", exact: true }).click()
      await card(page).getByText("Off", { exact: true }).waitFor()
      assert.equal(await card(page).getByRole("button", { name: "Discard", exact: true }).count(), 0, "no draft left")
      assert.equal(await card(page).getByRole("switch", { name: "Protect" }).getAttribute("aria-checked"), "false")
      assert.equal(await card(page).getByRole("switch", { name: "Apps & package updates" }).getAttribute("aria-checked"), "true", "its first services")
      assert.equal(await card(page).getByRole("button", { name: "Turn on", exact: true }).isDisabled(), false)
      assert.equal(await toast(page, "Gateway services").count(), 0, "nothing to say")
      await nav(page).getByRole("link", { name: "Dashboard" }).click()
      await board(page).waitFor()
      assert.equal(await page.getByRole("alertdialog", { name: "Discard changes?" }).count(), 0, "no leave ask")
    } finally {
      await close()
    }
  })

  test("a service the gateway lacks now but stored on stays on and switches off; off, the card offers the first service it has, or says it has none", async () => {
    seedGateway({ scope: { apps: true, protect: false, os: true }, available: { apps: true, protect: true, os: false }, placed: true, live: true })
    const { page, close } = await open("settings")
    try {
      const os = card(page).getByRole("switch", { name: "UniFi OS" })
      assert.equal(await os.getAttribute("aria-checked"), "true")
      assert.equal(await os.isDisabled(), false)
      await card(page).getByText("Not available on this gateway", { exact: true }).waitFor()
      await os.click()
      await card(page).getByRole("button", { name: "Save", exact: true }).click()
      await until(() => daemon.gateway().row?.scope.os === false, "UniFi OS off")
      assert.deepEqual(JSON.parse(puts().at(-1).body), { enabled: true, scope: { apps: true, protect: false, os: false } })
      await until(async () => await os.isDisabled(), "lacked and off, it is disabled")
    } finally {
      await close()
    }

    daemon.setGateway({ available: { apps: false, protect: true, os: true } })
    const second = await open("settings")
    try {
      await card(second.page).getByText("Off", { exact: true }).waitFor()
      assert.equal(await card(second.page).getByRole("switch", { name: "Protect" }).getAttribute("aria-checked"), "true", "Protect, where Apps is lacking")
      assert.equal(await card(second.page).getByRole("switch", { name: "Apps & package updates" }).getAttribute("aria-checked"), "false")
    } finally {
      await second.close()
    }

    daemon.setGateway({ available: { apps: false, protect: false, os: false } })
    const none = await open("settings")
    try {
      await card(none.page).getByText("No supported UniFi services found on this gateway.", { exact: true }).waitFor()
      assert.doesNotMatch(await card(none.page).innerText(), /turn Gateway services off/)
      assert.equal(await card(none.page).getByRole("button", { name: "Turn on", exact: true }).isDisabled(), true)
    } finally {
      await none.close()
    }
  })

  test("UniFi OS's drop-in missing: Re-apply sends the services stored and no Exit, which keeps a timed switch", async () => {
    seedGateway({ exit: DIRECT, revert: { exit: AURORA, at: new Date(Date.now() + HOUR).toISOString() }, scope: { apps: false, protect: false, os: true }, placed: false })
    const { page, close } = await open("")
    try {
      await gatewayTile(page).getByRole("link", { name: "UniFi OS: Drop-in missing" }).waitFor()
      await page.goto(daemon.url + "settings")
      await card(page).getByText("Drop-in missing", { exact: true }).waitFor()
      await card(page).getByRole("button", { name: "Re-apply", exact: true }).click()
      await card(page).getByText("Restart required", { exact: true }).waitFor()
      const [reapply] = puts()
      assert.deepEqual(JSON.parse(reapply.body), { enabled: true, scope: { apps: false, protect: false, os: true } })
      assert.deepEqual(daemon.gateway().row.revert?.exit, AURORA, "the timed switch holds")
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
