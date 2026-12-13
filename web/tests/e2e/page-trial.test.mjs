// The page end to end against the fake daemon: the Gateway services exit's UniFi OS trial. A pick for good while UniFi OS runs on
// the exit asks whether to try it for 5 minutes, naming the Exit it returns to; a trial's strip on every page names the site, both
// Exits and the time left on the gateway's clock, with Keep and Revert now; while it runs, no other switch of the exit is offered.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { gatewayRow } from "./fake-daemon.mjs"
import { addConnection, connectionKind, daemon, open as openPage, opened, requests, servePage, tile, until } from "./page-harness.mjs"

servePage()

const open = (path, options = {}) => openPage(path, { locale: "en-US", ...options })

const HOUR = 3_600_000
const TITLE = "UniFi OS"
const AURORA = { kind: "group", group: "all-aurora" }
const DIRECT = { kind: "direct" }
const NONE = { protect: false, drive: false, access: false, talk: false, connect: false }
/** The exit on `exit` with UniFi OS running through it, unless `host` says otherwise. */
const seedGateway = ({ exit = AURORA, revert = null, ...host } = {}) =>
  daemon.setGateway({ row: gatewayRow(1, exit, NONE, { name: TITLE, revert }), placed: true, live: true, ...host })

const exitOf = (page) => tile(page, TITLE).getByRole("combobox", { name: `Exit of ${TITLE}` })
const choice = (page) => page.locator("[data-slot=trial-choice]")
const strip = (page) => page.locator("[data-slot=trial-strip]")
const patches = () => requests("PATCH", "api/slots/gateway").map((r) => JSON.parse(r.body))
const left = async (page) => {
  const [, m, s] = (await strip(page).innerText()).match(/in (\d+):(\d\d)/) ?? []
  return Number(m) * 60 + Number(s)
}

/** Opens the tile's Exit menu and picks `value` for good. */
async function pick(page, value) {
  await exitOf(page).click()
  const menu = opened(page)
  await menu.locator("[cmdk-list]").waitFor()
  await menu.locator(`[cmdk-item][data-value="${value}"]`).click()
  await menu.waitFor({ state: "detached" })
}

/** Starts a trial of Direct from the tile's ask. */
async function tryDirect(page) {
  await pick(page, "direct")
  await choice(page).getByRole("button", { name: "Try for 5 min", exact: true }).click()
  await strip(page).waitFor()
}

describe("a UniFi OS trial", () => {
  test("a pick for good asks first, naming the Exit a trial returns to; Try sends tryExit and the strip names the site, both Exits and m:ss left", async () => {
    seedGateway()
    const { page, close } = await open("")
    try {
      await pick(page, "direct")
      await choice(page).waitFor()
      assert.match(await choice(page).innerText(), /Switch UniFi OS to Direct\?[\s\S]*Returns to[\s\S]*Aurora/)
      assert.equal(await choice(page).locator("[data-slot=trial-return-down]").count(), 0, "a working Exit to return to has no warning")
      assert.ok((await choice(page).innerText()).includes(new URL(page.url()).host), "the address is visible before switching")
      assert.equal(patches().length, 0, "the ask writes nothing")
      await choice(page).getByRole("button", { name: "Try for 5 min", exact: true }).click()
      await until(() => patches().length === 1, "the trial")
      assert.deepEqual(patches()[0], { kind: "tryExit", exit: DIRECT })
      await strip(page).waitFor()
      const words = await strip(page).innerText()
      assert.match(words, /gateway/, "the site's name")
      assert.match(words, /Trying Direct for UniFi OS/)
      assert.match(words, /back to .*Aurora\s+in [45]:\d\d/)
      assert.ok(await left(page) > 280, "five minutes on the gateway's clock")
      await tile(page, TITLE).locator("[data-slot=timer-segment]").waitFor()
    } finally {
      await close()
    }
  })

  test("Switch permanently sends the pick for good; with UniFi OS not running through the exit, or a timed switch holding, a pick asks nothing", async () => {
    seedGateway()
    const { page, close } = await open("")
    try {
      await pick(page, "direct")
      await choice(page).getByRole("button", { name: "Switch permanently", exact: true }).click()
      await until(() => patches().length === 1, "the pick for good")
      assert.deepEqual(patches()[0], { kind: "setExit", exit: DIRECT, duration: "always" })
      assert.equal(await strip(page).count(), 0)

      daemon.changeHost({ placed: false })
      await pick(page, "group:all-aurora")
      await until(() => patches().length === 2, "a pick with UniFi OS waiting on its drop-in")
      assert.equal(await choice(page).count(), 0, "no trial while UniFi OS doesn't run through the exit")

      daemon.changeHost({ placed: true })
      daemon.changeGateway({ exit: DIRECT, revert: { exit: AURORA, at: new Date(Date.now() + 4 * HOUR).toISOString() }, version: daemon.gateway().row.version + 1 })
      await tile(page, TITLE).locator("[data-slot=timer-segment]").waitFor()
      await pick(page, "group:all-aurora")
      await until(() => patches().length === 3, "a timed switch's way back")
      assert.equal(await choice(page).count(), 0, "a timed switch has to end before a trial")
    } finally {
      await close()
    }
  })

  test("with the Exit it would return to down, the repair leads and the risk is said", async () => {
    seedGateway()
    daemon.changeGateway({ status: "failed", downReason: "noUsableServer", server: null, appliedServer: null })
    const { page, close } = await open("")
    try {
      await pick(page, "direct")
      await choice(page).locator("[data-slot=trial-return-down]").waitFor()
      const buttons = await choice(page).getByRole("button").allInnerTexts()
      assert.equal(buttons.at(-1), "Switch permanently", "the repair is the last, primary button")
      await page.keyboard.press("Escape")
      await choice(page).waitFor({ state: "detached" })
      assert.equal(patches().length, 0, "Cancel writes nothing")
    } finally {
      await close()
    }
  })

  test("while it runs, the tile's menu offers only Keep and the way back, and the strip's Keep and Revert now are on every page", async () => {
    seedGateway()
    const { page, close } = await open("")
    try {
      await tryDirect(page)
      await exitOf(page).click()
      const menu = opened(page)
      await menu.locator("[cmdk-list]").waitFor()
      assert.deepEqual((await menu.locator("[cmdk-item]").evaluateAll((items) => items.map((i) => i.getAttribute("data-value")))).toSorted(), ["direct", "group:all-aurora"])
      await menu.getByText("Keep or revert the trial before another switch", { exact: true }).waitFor()
      assert.equal(await menu.getByRole("radiogroup", { name: "Switch for" }).count(), 0, "no timed switch over a trial")
      assert.match(await menu.locator("[data-slot=timed-band]").innerText(), /Trial · \d:\d\d left/)
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })

      await page.goto(daemon.url + "servers")
      await strip(page).waitFor()
      await strip(page).getByRole("button", { name: "Keep", exact: true }).click()
      await until(() => patches().length === 2, "Keep")
      assert.deepEqual(patches()[1], { kind: "keep" })
      await strip(page).waitFor({ state: "detached" })
      assert.deepEqual(daemon.gateway().row.exit, DIRECT)
      assert.equal(daemon.gateway().row.revert, null)

      await page.goto(daemon.url)
      await pick(page, "group:all-aurora")
      await choice(page).getByRole("button", { name: "Try for 5 min", exact: true }).click()
      await strip(page).waitFor()
      await strip(page).getByRole("button", { name: "Revert now", exact: true }).click()
      await until(() => patches().length === 4, "Revert now")
      assert.deepEqual(patches()[3], { kind: "revertNow" })
      await strip(page).waitFor({ state: "detached" })
      assert.deepEqual(daemon.gateway().row.exit, DIRECT, "back to the Exit it was tried from")
    } finally {
      await close()
    }
  })

  test("a late Keep cannot be pressed again as a permanent switch or applied to a different trial", async () => {
    seedGateway()
    const { page, close } = await open("")
    try {
      await tryDirect(page)
      await page.route("**/api/slots/gateway", async (r) => {
        daemon.elapse(5 * 60_000 + 1_000)
        await r.continue()
      })
      await strip(page).getByRole("button", { name: "Keep", exact: true }).click()
      await page.getByText(/changed elsewhere/).waitFor()
      await strip(page).waitFor({ state: "detached" })
      assert.equal(await page.getByRole("button", { name: "Keep mine" }).count(), 0)
      assert.deepEqual(daemon.gateway().row.exit, AURORA)
    } finally {
      await close()
    }
  })

  test("deleting the trial exit offers a return to the original exit without a conflicting switch", async () => {
    daemon.set({ slots: new Map() })
    seedGateway({ revert: { exit: DIRECT, trial: true, at: new Date(Date.now() + 240_000).toISOString() } })
    const { page, close } = await open("groups/all-aurora")
    try {
      await page.getByRole("button", { name: "Delete All Aurora" }).click()
      const ask = page.getByRole("alertdialog")
      await ask.getByRole("button", { name: "Revert to Direct" }).click()
      await until(() => daemon.gateway().row.revert === null, "the gateway returned")
      assert.deepEqual(patches(), [{ kind: "revertNow" }])
      assert.deepEqual(daemon.gateway().row.exit, DIRECT)
      assert.ok(daemon.group("all-aurora"), "the owner still chooses whether to delete the group")
    } finally {
      await close()
    }
  })

  test("the gateway ends a trial nobody kept, and the strip goes with it", async () => {
    seedGateway()
    const { page, close } = await open("")
    try {
      await tryDirect(page)
      daemon.elapse(5 * 60_000 + 1_000)
      await strip(page).waitFor({ state: "detached" })
      assert.deepEqual(daemon.gateway().row.exit, AURORA)
      await tile(page, TITLE).locator("[data-slot=timer-segment]").waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("a browser clock hours off still counts the gateway's five minutes", async () => {
    seedGateway()
    const { page, close } = await open("", { clock: Date.now() - 3 * HOUR })
    try {
      await tryDirect(page)
      const seconds = await left(page)
      assert.ok(seconds > 280 && seconds <= 300, `${seconds}s left`)
    } finally {
      await close()
    }
  })

  test("on a phone the strip keeps the site, the time left and both actions on screen", async () => {
    seedGateway()
    const { page, close } = await open("", { width: 390, height: 844, touch: true })
    try {
      await tryDirect(page)
      const width = await page.evaluate(() => document.documentElement.clientWidth)
      for (const name of ["Keep", "Revert now"]) {
        const box = await strip(page).getByRole("button", { name, exact: true }).boundingBox()
        assert.ok(box && box.x >= 0 && box.x + box.width <= width, `${name} on screen`)
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "no sideways scroll")
      assert.match(await strip(page).innerText(), /gateway[\s\S]*back to/)
    } finally {
      await close()
    }
  })

  test("a long return name leaves the countdown visible on a narrow phone with enlarged text", async () => {
    seedGateway({ exit: DIRECT, revert: { exit: AURORA, trial: true, at: new Date(Date.now() + 240_000).toISOString() } })
    daemon.renameGroup("all-aurora", "Длинное имя резервной группы серверов")
    const { page, close } = await open("", { width: 320, height: 844, locale: "ru-RU", touch: true })
    try {
      const time = strip(page).locator("[data-slot=trial-time]")
      await time.waitFor()
      await page.evaluate(() => { document.documentElement.style.fontSize = "150%" })
      assert.match(await time.innerText(), /через \d:\d\d/)
      assert.ok(await time.evaluate((el) => {
        const rect = el.getBoundingClientRect()
        return el.clientWidth >= el.scrollWidth && rect.right <= document.documentElement.clientWidth &&
          document.elementFromPoint(rect.right - 2, rect.top + rect.height / 2) === el &&
          document.documentElement.scrollWidth <= document.documentElement.clientWidth
      }), "the last digit can be seen")
    } finally {
      await close()
    }
  })

  test("the first turn on says there is nothing to return to yet and asks for a private way in", async () => {
    daemon.setGateway({ row: null, placed: false, live: false })
    const { page, close } = await open("")
    try {
      await addConnection(page).click()
      await connectionKind(page, /UniFi OS/).click()
      const dialog = page.getByRole("dialog", { name: "New UniFi OS client", exact: true })
      await dialog.locator("[data-slot=trial-first-setup]").getByText(/nothing to return to yet/).waitFor()
    } finally {
      await close()
    }
  })
})
