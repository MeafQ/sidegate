// The page end to end against the fake daemon: a leave of the Dashboard or of Settings, by a link or by the browser's Back, asks
// first while a connection dialog or a name typed in place holds a draft, and lets a clean or write-held one go; and a
// new VPN Client's create with no answer says it in its dialog, whose Retry sends that create again under its key.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { BR0, slotView } from "./fake-daemon.mjs"
import { BASE, chooseConnection, creates, daemon, nav, newSlot, open as openPage, requests, servePage, tile, toast, until } from "./page-harness.mjs"
import { addAllow, chips, pickSome } from "./allow-field.mjs"

servePage()

/** Every check reads the page's English words. */
const open = (path, options = {}) => openPage(path, { locale: "en-US", ...options })

const ask = (page) => page.getByRole("alertdialog", { name: "Discard changes?" })
const keepEditing = (page) => ask(page).getByRole("button", { name: "Keep editing" }).click()
const discard = (page) => ask(page).getByRole("button", { name: "Discard", exact: true }).click()
const events = (page) => nav(page).getByRole("link", { name: /^Events/ }).first().click()
const dashboard = (page) => nav(page).getByRole("link", { name: /^Dashboard/ }).first().click()
const path = (page) => new URL(page.url()).pathname.replace(/\/?$/, "/")
const nameField = (page) => newSlot(page).getByRole("textbox", { name: "Name" })

/** A proxy beside EU, whose settings open in the listener's dialog. */
const seedProxy = () => {
  const ingress = { kind: "proxy", interfaces: [BR0.name], port: 1080, allow: [], username: "", udp: true }
  daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["socks", { ...slotView("socks", 1, { name: "Laptop proxy", exit: { kind: "direct" }, ingress }), createdAt: new Date(Date.now() + 1000).toISOString() }]]) })
}

/** Leaves by `leave`, and checks the ask stops it: Keep editing stays with `field` as typed and in focus, a second leave's Discard
 * goes on to `to`. */
async function asksBeforeLeaving(page, { leave, field, typed, at, to }) {
  await leave(page)
  await ask(page).waitFor()
  await keepEditing(page)
  await ask(page).waitFor({ state: "detached" })
  assert.equal(path(page), BASE + (at && `${at}/`), "Keep editing stays")
  assert.equal(await field.inputValue(), typed, "with the typing")
  await until(() => field.evaluate((el) => el === document.activeElement), "the keys back on the field")
  await leave(page)
  await ask(page).waitFor()
  await discard(page)
  await page.waitForURL((url) => url.pathname === BASE + to)
}

describe("leaving a draft", () => {
  test("a new VPN Client's typed name asks before Back leaves the Dashboard; untouched, the dialog goes without asking", async () => {
    const { page, close } = await open("events")
    try {
      await dashboard(page)
      await chooseConnection(page, /VPN Client/)
      await page.goBack()
      await page.waitForURL(/\/events$/)
      assert.equal(await ask(page).count(), 0, "a dialog as it opened holds nothing")
      await dashboard(page)
      await chooseConnection(page, /VPN Client/)
      await nameField(page).fill("Study room")
      await asksBeforeLeaving(page, { leave: (p) => p.goBack(), field: nameField(page), typed: "Study room", at: "", to: "events" })
      await page.getByRole("heading", { name: "Events" }).first().waitFor()
      await page.goForward()
      await tile(page, "EU").waitFor()
      assert.equal(await newSlot(page).count(), 0, "Discard dropped the dialog")
      assert.equal(creates().length, 0, "nothing sent")
    } finally {
      await close()
    }
  })

  test("a tile's name typed in place asks before a link leaves the Dashboard", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByRole("button", { name: "Rename EU" }).click()
      const field = tile(page, "EU").getByLabel("Name of EU")
      await field.fill("Study room")
      await asksBeforeLeaving(page, { leave: events, field, typed: "Study room", at: "", to: "events" })
      assert.equal(daemon.slot("eu").name, "EU", "nothing saved")
    } finally {
      await close()
    }
  })

  test("UniFi OS's dialog with an app ticked asks before Back leaves the Dashboard", async () => {
    const { page, close } = await open("events")
    try {
      await dashboard(page)
      await chooseConnection(page, /UniFi OS/)
      const dialog = page.getByRole("dialog", { name: "New UniFi OS client", exact: true })
      await dialog.getByRole("checkbox", { name: "Protect" }).click()
      await page.goBack()
      await ask(page).waitFor()
      await keepEditing(page)
      assert.equal(path(page), BASE, "Keep editing stays")
      assert.equal(await dialog.getByRole("checkbox", { name: "Protect" }).getAttribute("aria-checked"), "true", "with the tick")
      await page.goBack()
      await discard(page)
      await page.waitForURL(/\/events$/)
    } finally {
      await close()
    }
  })

  test("the browser's Back asks over a listener's dialog as its Escape does: a stored proxy's port, a new forward's target", async () => {
    seedProxy()
    const { page, close } = await open("settings")
    try {
      await dashboard(page)
      await tile(page, "Laptop proxy").locator("[data-slot=listener-settings]").click()
      const dialog = page.getByRole("dialog", { name: "Settings of Laptop proxy" })
      const port = dialog.getByLabel("Port", { exact: true })
      await port.fill("13123")
      await page.goBack()
      await ask(page).waitFor()
      await keepEditing(page)
      await ask(page).waitFor({ state: "detached" })
      assert.equal(path(page), BASE, "Keep editing stays on the Dashboard")
      assert.equal(await port.inputValue(), "13123", "the dialog keeps the typing")
      await until(() => port.evaluate((el) => el === document.activeElement), "the keys back on the port, inside the dialog")
      await page.keyboard.press("Escape")
      await ask(page).waitFor()
      await discard(page)
      await dialog.waitFor({ state: "detached" })
      assert.equal(path(page), BASE, "the dialog's own Discard closes it and stays")

      await chooseConnection(page, /Port forward/)
      const forward = page.getByRole("dialog").getByLabel("Target", { exact: true })
      await forward.fill("lab.local")
      await page.goBack()
      await ask(page).waitFor()
      await discard(page)
      await page.waitForURL(/\/settings$/)
      await page.goForward()
      await tile(page, "Laptop proxy").waitFor()
      assert.equal(await page.getByRole("dialog").count(), 0, "Discard took the dialog")
      assert.equal(daemon.slot("socks").ingress.port, 1080, "nothing saved")
    } finally {
      await close()
    }
  })

  test("a UniFi key typed asks before a link leaves Settings, and a move within Settings doesn't", async () => {
    const { page, close } = await open("settings")
    try {
      const typed = page.getByLabel("API key", { exact: true })
      await typed.fill("k3y-typed")
      await page.evaluate(() => { window.location.hash = "about" })
      await page.waitForTimeout(200)
      assert.equal(await ask(page).count(), 0, "a move to another part of Settings asks nothing")
      assert.equal(await typed.inputValue(), "k3y-typed")
      await asksBeforeLeaving(page, { leave: events, field: typed, typed: "k3y-typed", at: "settings", to: "events" })
      assert.equal(daemon.log().filter((r) => r.method === "PUT" && r.path.includes("unifi/key")).length, 0, "nothing saved")
    } finally {
      await close()
    }
  })
})
for (const [kind, settings] of [
  ["smartDns", "smartdns-settings"],
  ["proxy", "listener-settings"],
]) {
  /* A Network connection's chip stands beside its subnet, which says the rest of the address. */
  const chip = (last) => (kind === "smartDns" ? "." : "192.168.1.") + last
  const seed = () => {
    const ingress = { kind, interfaces: ["br0"], allow: [], ...(kind === "proxy" ? { port: 1080, username: "", udp: true } : {}) }
    const slot = slotView("office", 1, { name: "Office", exit: { kind: "direct" }, ingress })
    daemon.set({ slots: new Map([[slot.id, slot]]) })
    return ingress
  }
  const edit = async (page) => {
    await tile(page, "Office").locator(`[data-slot=${settings}]`).click()
    const dialog = page.getByRole("dialog", { name: /^Settings of / })
    if (kind === "smartDns") await pickSome(dialog)
    await addAllow(page, dialog, "192.168.1.5")
    const allow = chips(dialog)
    return { dialog, allow, save: dialog.getByRole("button", { name: "Save", exact: true }) }
  }

  test(`${kind} settings keep the first edit's revision across another editor's save`, async () => {
    const ingress = seed()
    const { page, close } = await open("")
    try {
      const { dialog, allow, save } = await edit(page)
      const theirs = ["192.168.1.7/32"]
      daemon.changeSlot("office", { name: "Work", ingress: { ...ingress, allow: theirs } })
      await dialog.getByRole("heading", { name: "Settings of Work" }).waitFor()
      await save.click()
      await toast(page, "changed elsewhere").getByText(/192\.168\.1\.7 · Save again to apply/).waitFor()
      const [write] = requests("PUT", "api/slots/office")
      assert.deepEqual([write.ifMatch, write.status], ['"1"', 412])
      assert.deepEqual(daemon.slot("office").ingress.allow, theirs)
      assert.equal(await allow.innerText(), chip(5))
      await save.click()
      await dialog.waitFor({ state: "detached" })
      assert.equal(requests("PUT", "api/slots/office")[1].ifMatch, '"2"')
      assert.deepEqual(daemon.slot("office").ingress.allow, ["192.168.1.5/32"])
    } finally { await close() }
  })

  test(`${kind} settings keep newer edits when an earlier save lands on Retry`, async () => {
    seed()
    const { page, close } = await open("", { clock: true })
    try {
      const { dialog, allow, save } = await edit(page)
      const lost = []
      const abort = (route) => { lost.push(route.request().headers()["idempotency-key"]); return route.abort() }
      await page.route("**/api/slots/office", abort)
      await save.click()
      await until(() => lost.length, "the first save")
      await page.clock.fastForward(31_000)
      await dialog.getByText("Request timed out").waitFor()
      await page.unroute("**/api/slots/office", abort)
      await allow.getByRole("button").click()
      await addAllow(page, dialog, "192.168.1.8")
      await dialog.getByRole("button", { name: "Retry" }).click()
      await until(() => daemon.slot("office").version === 2, "the first save landed")
      await until(() => save.isEnabled(), "the newer draft is ready to save")
      assert.equal(requests("PUT", "api/slots/office")[0].idempotencyKey, lost[0])
      assert.deepEqual(daemon.slot("office").ingress.allow, ["192.168.1.5/32"])
      assert.equal(await allow.innerText(), chip(8))
      await save.click()
      await dialog.waitFor({ state: "detached" })
      assert.equal(requests("PUT", "api/slots/office")[1].ifMatch, '"2"')
      assert.deepEqual(daemon.slot("office").ingress.allow, ["192.168.1.8/32"])
    } finally { await close() }
  })
}

for (const [first, next, kind] of [["Proxy", "Network", "smartDns"], ["Network", "Proxy", "proxy"]]) {
  test(`a timed-out ${first} creation leaves New ${next} with its own draft and request`, async () => {
    const { page, close } = await open("events", { clock: true })
    try {
      await dashboard(page)
      const dialog = page.getByRole("dialog")
      const create = dialog.getByRole("button", { name: "Create", exact: true })
      const add = page.locator("[data-slot=add-connection]")
      const lost = []
      const abort = (route) => { lost.push(route.request().headers()["idempotency-key"]); return route.abort() }
      await page.route("**/api/slots/*", abort)
      await chooseConnection(page, first)
      await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Earlier draft")
      await create.click()
      await until(() => lost.length, "the first create")
      assert.equal(await add.getAttribute("aria-busy"), "true")
      assert.equal(await add.getAttribute("aria-disabled"), "true")
      await page.clock.fastForward(31_000)
      await dialog.getByText("Request timed out").waitFor()
      await page.goBack()
      await page.waitForURL(/\/events$/)
      await toast(page, "timed out").getByRole("button", { name: "Retry" }).waitFor()
      await page.unroute("**/api/slots/*", abort)
      await dashboard(page)
      await chooseConnection(page, next)
      assert.notEqual(await dialog.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Earlier draft")
      assert.equal(await dialog.getByRole("button", { name: "Retry" }).count(), 0)
      await create.click()
      await dialog.waitFor({ state: "detached" })
      assert.equal(creates().length, 1)
      assert.equal(JSON.parse(creates()[0].body).ingress.kind, kind)
      assert.notEqual(creates()[0].idempotencyKey, lost[0])
      await chooseConnection(page, first)
      await dialog.getByRole("button", { name: "Retry" }).waitFor()
      assert.equal(await dialog.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Earlier draft")
    } finally { await close() }
  })
}

describe("a new VPN Client's no answer", () => {
  test("says it in the dialog, with no toast, and its Retry makes the one slot under the same key and closes the dialog", async () => {
    const { page, close } = await open("", { clock: true })
    try {
      let down = true
      const lost = []
      await page.route("**/api/slots/*", (r) => {
        if (!down || r.request().method() !== "PUT") return r.continue()
        lost.push(r.request().headers()["idempotency-key"])
        return r.abort()
      })
      await chooseConnection(page, /VPN Client/)
      await nameField(page).fill("Study room")
      await newSlot(page).getByRole("button", { name: "Create", exact: true }).click()
      await until(() => lost.length > 0, "the create out")
      await page.clock.fastForward(31_000)
      const retry = newSlot(page).getByRole("button", { name: "Retry" })
      await newSlot(page).getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await toast(page, "timed out").count(), 0, "the dialog says it, and no toast does")
      assert.equal(await nameField(page).inputValue(), "Study room", "the dialog holds what was sent")
      down = false
      await retry.click()
      await tile(page, "Study room").waitFor()
      await newSlot(page).waitFor({ state: "detached" })
      assert.equal(creates().length, 1, "one create landed")
      assert.equal(creates()[0].idempotencyKey, lost[0], "Retry sent the same create under its key")
      assert.equal(daemon.slots().filter((s) => s.name === "Study room").length, 1, "one slot")
      await page.waitForTimeout(300)
      assert.equal(await toast(page, "timed out").count(), 0, "no toast after")
    } finally {
      await close()
    }
  })

  test("a dialog kept for its Retry leaves without asking, and its toast takes the Retry over", async () => {
    const { page, close } = await open("events", { clock: true })
    try {
      await dashboard(page)
      await page.route("**/api/slots/*", (r) => (r.request().method() === "PUT" ? r.abort() : r.continue()))
      await chooseConnection(page, /VPN Client/)
      await nameField(page).fill("Study room")
      await newSlot(page).getByRole("button", { name: "Create", exact: true }).click()
      await page.clock.fastForward(31_000)
      await newSlot(page).getByRole("button", { name: "Retry" }).waitFor()
      await page.goBack()
      await page.waitForURL(/\/events$/)
      assert.equal(await ask(page).count(), 0, "the write store holds it")
      await toast(page, "timed out").getByRole("button", { name: "Retry" }).waitFor()
    } finally {
      await close()
    }
  })
})
