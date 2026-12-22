// Who a Network connection takes of networks others already have parts of: what the list of networks says is free, each network's own
// block, the ranges and clients put in it, and the same words on the tile.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { allowBox, pasteAllow, pickSome, scopeBlock } from "./allow-field.mjs"
import { allowOf, network, seedNetworks } from "./network-seed.mjs"
import { cardWords, chooseConnection, creates, daemon, open, opened, pressOver, requests, servePage, tile, until } from "./page-harness.mjs"

servePage()

const words = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim()
const all = async (locator) => (await locator.allInnerTexts()).map((text) => text.replace(/\s+/g, " ").trim())
const networksOf = (dialog) => dialog.getByRole("combobox", { name: /^(Networks|Сети)$/, includeHidden: true })
const chipsOn = (dialog, bridge) => all(scopeBlock(dialog, bridge).locator("[data-chip]"))
const takenOn = (dialog, bridge) => all(scopeBlock(dialog, bridge).locator("[data-slot=taken] [data-part=owner]"))
const pillsOn = (dialog, bridge) => scopeBlock(dialog, bridge).locator("[data-slot=free] button")
const stands = (dialog, bridge, chips, why) => until(async () => JSON.stringify(await chipsOn(dialog, bridge)) === JSON.stringify(chips), `${bridge} has ${JSON.stringify(chips)}: ${why}`)
const button = (dialog, name) => dialog.getByRole("button", { name, exact: true })
const closed = (page) => opened(page).waitFor({ state: "detached" })
const focused = (locator) => locator.evaluate((el) => el === document.activeElement)

/** A new Network connection's dialog, on the networks named. */
async function newOn(page, ...names) {
  await chooseConnection(page, "Network")
  const dialog = page.getByRole("dialog", { name: "New network", exact: true, includeHidden: true })
  await networksOf(dialog).click()
  for (const name of names) await opened(page).getByRole("option", { name }).click()
  await page.keyboard.press("Escape")
  await closed(page)
  return dialog
}
async function settingsOf(page, name) {
  await tile(page, name).locator("[data-slot=smartdns-settings]").click()
  const dialog = page.getByRole("dialog", { name: `Settings of ${name}`, includeHidden: true })
  await dialog.waitFor()
  return dialog
}
/** Another connection, Late, comes to `bridge` while the page looks on. */
function arrives(bridge, allow) {
  daemon.set({ slots: new Map([...daemon.slots().map((slot) => [slot.id, slot]), ["late", network(daemon, "late", "Late", [bridge], allow)]]) })
  daemon.changeSlot("late", {})
}
const allowed = () => JSON.parse(creates()[0].body).ingress.allow

describe("the list of networks", () => {
  test("a row says Free, Shared with who has what, or Full, and a shared one ticked opens what is free of it", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page)
      await networksOf(dialog).click()
      const menu = opened(page)
      const row = (name) => menu.getByRole("option", { name })
      assert.deepEqual(await all(menu.getByRole("option")), [
        "Default · br0 192.168.1.0/24 Shared Office .10–.50 · Streaming .128–.255", "IoT · br20 192.168.20.0/24 Full · Cameras", "Guest · br30 192.168.30.0/24 Free",
        "Home · br40 192.168.40.0/24 Shared Kids 4 devices", "Campus · br50 10.50.0.0/22 Shared Lab .3.0–.3.255", "Plant · br60 10.60.0.0/16 Shared PLCs .10.0–.10.255 + 3 devices",
      ])
      assert.deepEqual(await menu.getByRole("option").evaluateAll((rows) => rows.map((el) => el.getAttribute("aria-disabled") === "true")), [false, true, false, false, false, false])

      await row(/^Default/).click()
      assert.deepEqual((await all(menu.getByRole("option"))).slice(1, 3), [".0–.9 10 free", ".51–.127 77 free"])
      await row(/^\.51–\.127/).click()
      assert.equal(await row(/^\.51–\.127/).getAttribute("aria-checked"), "true")
      await stands(dialog, "br0", [".51–.127"], "a tick puts it in its block")
      await row(/^\.51–\.127/).click()
      assert.equal(await row(/^\.51–\.127/).getAttribute("aria-checked"), "false")
      assert.equal(await row(/^Default/).getAttribute("aria-checked"), "true", "the network stays chosen")
      await stands(dialog, "br0", [], "and takes it out")

      /* Single clients are holes in one stretch, and the list opens a wide range beside them. */
      await row(/^Home/).click()
      await row(/^Everyone else 252 free/).click()
      await stands(dialog, "br40", [".0–.255 (excl. 4)"], "what is left, by what is missing")

      const search = menu.locator("[cmdk-input]")
      await search.fill("office")
      assert.deepEqual((await all(menu.getByRole("option")))[0], "Default · br0 192.168.1.0/24 Shared Office .10–.50 · Streaming .128–.255", "found by who is on it")
      await search.fill("")
      await button(menu, "Select all available").click()
      assert.equal(await words(networksOf(dialog)), "5 networks", "all but the one someone has")
      assert.equal(await row(/^IoT/).getAttribute("aria-checked"), "false")
      await button(menu, "Clear").click()
      await row(/^Default/).click()
    } finally { await close() }
  })

  test("a network that came to be taken whole can be let go, and not taken again", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Guest/)
      arrives("br30", [])
      await dialog.getByText("Late already routes Guest", { exact: true }).waitFor()
      assert.equal(await scopeBlock(dialog, "br30").count(), 0, "nothing is left to choose there")
      await networksOf(dialog).click()
      const guest = opened(page).getByRole("option", { name: /^Guest/ })
      await guest.click()
      assert.deepEqual([await guest.getAttribute("aria-checked"), await guest.getAttribute("aria-disabled")], ["false", "true"])
      assert.match(await words(guest), /Full · Late$/)
    } finally { await close() }
  })
})

describe("a network's block", () => {
  test("a network no one else is on is whole or Selected, and says no more", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Guest/)
      const block = scopeBlock(dialog, "br30")
      assert.equal(await words(block), "Whole network Selected")
      assert.equal(await block.getByRole("radio", { name: "Whole network" }).getAttribute("aria-checked"), "true")
      await pickSome(dialog, "Guest")
      assert.equal(await dialog.getByText("Required", { exact: true }).count(), 0, "nothing was asked yet")
      assert.deepEqual([await block.locator("[data-slot=subnet-bar]").count(), await block.locator("[data-slot=occupancy]").count()], [0, 0])
      await pressOver(button(dialog, "Create"), allowBox(dialog, "Guest"))
      await block.getByText("Required", { exact: true }).waitFor()
      await block.getByRole("radio", { name: "Whole network" }).click()
      await button(dialog, "Create").click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(allowed(), [])
      assert.equal(await words(tile(page, "Guest").locator("[data-slot=tile-networks]")), "Guest · br30")
    } finally { await close() }
  })

  test("a shared one shows who has what, offers what is left, and never falls back to the whole network", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Default/)
      const block = scopeBlock(dialog, "br0")
      const pills = pillsOn(dialog, "br0")
      assert.equal(await block.getByRole("radio").count(), 0, "no Whole network where others have a part")
      const taken = block.locator("[data-slot=taken]")
      assert.deepEqual(await takenOn(dialog, "br0"), ["Office .10–.50", "Streaming .128–.255"])
      assert.equal(await cardWords(taken.getByText("Office")), "192.168.1.10–.50")
      const bar = block.locator("[data-slot=subnet-bar]")
      const drawn = () => bar.locator("[data-part]").evaluateAll((parts) => parts.map((el) => [el.dataset.part, Math.round(parseFloat(el.style.left) * 2.56), Math.round(parseFloat(el.style.width) * 2.56)]))
      assert.equal((await bar.boundingBox()).height, 6)
      assert.deepEqual(await drawn(), [["taken", 10, 41], ["taken", 128, 128]])
      assert.deepEqual(await all(pills), [".0–.9", ".51–.127", "Everyone else"])

      /* By the keys alone: a pressed pill goes, and the next one has them. */
      await pills.nth(1).focus()
      await page.keyboard.press("Enter")
      await stands(dialog, "br0", [".51–.127"], "a pill is one press")
      assert.deepEqual(await drawn(), [["taken", 10, 41], ["taken", 128, 128], ["mine", 51, 77]])
      assert.deepEqual(await all(pills), ["Everyone else .0–.9"])
      await until(() => focused(pills.first()), "the keys on the pill in its place")
      await page.keyboard.press("Enter")
      await stands(dialog, "br0", [".0–.9", ".51–.127"], "and the rest")
      assert.equal(await words(block.locator("[data-slot=free]")), "Nothing left")
      await until(() => focused(allowBox(dialog)), "the keys on the box once no pill is left")

      for (const label of ["Remove 192.168.1.0–.9", "Remove 192.168.1.51–.127"]) await block.getByRole("button", { name: label, exact: true }).click()
      await block.getByText("Required", { exact: true }).waitFor()
      assert.equal(await allowBox(dialog).getAttribute("aria-invalid"), "true")
      assert.equal(await words(allowBox(dialog)), "Add clients, IPs or ranges")
      await pressOver(button(dialog, "Create"), allowBox(dialog))
      await pills.last().click()
      await button(dialog, "Create").click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(allowed(), [...allowOf("192.168.1.0", "192.168.1.9"), ...allowOf("192.168.1.51", "192.168.1.127")].toSorted())
      assert.equal(await words(tile(page, "Default").locator("[data-slot=tile-networks]")), "Default .0–.9, .51–.127")
    } finally { await close() }
  })

  test("scattered clients leave one Everyone else, whose chip says how many it misses", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Home/)
      const block = scopeBlock(dialog, "br40")
      const taken = block.locator("[data-slot=taken]")
      assert.deepEqual(await takenOn(dialog, "br40"), ["Kids 4 devices"])
      assert.equal(await cardWords(taken.getByText("Kids")), "Switch\n192.168.40.14\nEcho Dot\n192.168.40.20\n192.168.40.23\nGalaxy Tab\n192.168.40.88")
      assert.equal(await block.locator("[data-slot=subnet-bar]").count(), 0, "single clients can't be read on a bar")
      assert.deepEqual(await all(pillsOn(dialog, "br40")), ["Everyone else 252"])
      await pillsOn(dialog, "br40").click()
      await stands(dialog, "br40", [".0–.255 (excl. 4)"], "never as the whole subnet")
      await button(dialog, "Create").click()
      await dialog.waitFor({ state: "hidden" })
      assert.equal(await words(tile(page, "Home").locator("[data-slot=tile-networks]")), "Home .0–.255 (excl. 4)")
      const again = await settingsOf(page, "Home")
      await stands(again, "br40", [".0–.255 (excl. 4)"], "as stored")
      assert.equal(await button(again, "Save").isDisabled(), true)
    } finally { await close() }
  })

  test("a small range in a wide subnet draws no bar, and a /22 names its last two octets", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Campus/, /^Plant/)
      const [campus, plant] = ["br50", "br60"].map((bridge) => scopeBlock(dialog, bridge))
      assert.deepEqual([await takenOn(dialog, "br50"), await campus.locator("[data-slot=subnet-bar]").count()], [["Lab .3.0–.3.255"], 1])
      assert.deepEqual([await takenOn(dialog, "br60"), await plant.locator("[data-slot=subnet-bar]").count()], [["PLCs .10.0–.10.255 + 3 devices"], 0])
      await pillsOn(dialog, "br50").click()
      await stands(dialog, "br50", [".0.0–.2.255"], "all but the Lab's")
    } finally { await close() }
  })

  test("a range and two devices, typed and ticked, come back in Settings as they were, with nothing to save", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Default/)
      await allowBox(dialog).click()
      const menu = opened(page)
      const search = menu.locator("[cmdk-input]")
      const free = menu.getByRole("group", { name: "Fixed IP" })
      await free.getByRole("option", { name: /Apple TV/ }).waitFor()
      await menu.getByRole("group", { name: /^Dynamic IP · IP may change$/ }).getByRole("option", { name: /iPhone/ }).waitFor()
      assert.deepEqual(await all(menu.locator("[cmdk-group-heading]")), ["Fixed IP", "Dynamic IP · IP may change", "In Office", "In Streaming"], "what others have comes last")
      const kids = menu.getByRole("group", { name: "In Streaming" }).getByRole("option", { name: /Kids iPad/ })
      assert.equal(await kids.getAttribute("aria-disabled"), "true")

      await search.fill("50-")
      await menu.getByText("First and last address, like 50-99", { exact: true }).waitFor()
      await search.fill("51-99")
      assert.deepEqual(await all(menu.getByRole("option")), ["Add 192.168.1.51–.99 49 IPs", "Doorbell 192.168.1.52", "Kitchen speaker 192.168.1.71"], "the clients in it")
      await search.press("Enter")
      await stands(dialog, "br0", [".51–.99"], "Enter adds it")
      assert.equal(await menu.getByRole("option", { name: /Doorbell/ }).getAttribute("aria-checked"), "true", "a client in the range is in")
      for (const name of [/Apple TV/, /iPhone/]) await free.or(menu.getByRole("group", { name: /^Dynamic IP/ })).getByRole("option", { name }).click()
      await page.keyboard.press("Escape")
      await closed(page)
      const mine = [".51–.99", "Apple TV .104", "iPhone .112"]
      await stands(dialog, "br0", mine, "devices by name")
      await button(dialog, "Create").click()
      await dialog.waitFor({ state: "hidden" })
      const stored = [...allowOf("192.168.1.51", "192.168.1.99"), "192.168.1.104/32", "192.168.1.112/32"].toSorted()
      assert.deepEqual(allowed(), stored)
      const networks = tile(page, "Default").locator("[data-slot=tile-networks]")
      assert.deepEqual([await words(networks), await cardWords(networks)], ["Default .51–.99 + 2 devices", "Default · br0\n192.168.1.51–.99, .104, .112"])

      const again = await settingsOf(page, "Default")
      await stands(again, "br0", mine, "as stored")
      const save = button(again, "Save")
      assert.equal(await save.isDisabled(), true, "nothing changed")
      const block = scopeBlock(again, "br0")
      await block.getByRole("button", { name: "Remove Apple TV · 192.168.1.104", exact: true }).click()
      assert.equal(await save.isEnabled(), true)
      await allowBox(again).click()
      await opened(page).getByRole("option", { name: /Apple TV/ }).click()
      await page.keyboard.press("Escape")
      await closed(page)
      await stands(again, "br0", mine, "put back")
      assert.equal(await save.isDisabled(), true, "ended where it began")
      await page.keyboard.press("Escape")
      await again.waitFor({ state: "detached" })
      assert.equal(await page.getByRole("alertdialog").count(), 0, "so closing asks nothing")
      assert.equal(requests("PUT", "api/slots/" + creates()[0].path.split("/").at(-1)).length, 1)
    } finally { await close() }
  })

  test("part of one network and all of another are stored as one list, and come back as two blocks", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Default/, /^Guest/)
      const note = dialog.locator("[id$='allow-note']")
      await scopeBlock(dialog, "br0").getByRole("button", { name: "Add 192.168.1.51–.127" }).click()
      await dialog.getByRole("combobox", { name: "Exit", exact: true }).click()
      await opened(page).locator('[data-value="server:l-ams"]').click()
      assert.equal(await words(note), "IPv6 traffic on Default and Guest stays on UniFi.")
      await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Mixed")
      await button(dialog, "Create").click()
      await dialog.waitFor({ state: "hidden" })
      const stored = [...allowOf("192.168.1.51", "192.168.1.127"), "192.168.30.0/24"].toSorted()
      assert.deepEqual(allowed(), stored)
      const networks = tile(page, "Mixed").locator("[data-slot=tile-networks]")
      assert.deepEqual([await words(networks), await cardWords(networks)], ["Default .51–.127, Guest", "Default · br0\n192.168.1.51–.127\nGuest · br30\n192.168.30.1"])

      const again = await settingsOf(page, "Mixed")
      await stands(again, "br0", [".51–.127"], "its part")
      const whole = scopeBlock(again, "br30").getByRole("radio", { name: "Whole network" })
      assert.equal(await whole.getAttribute("aria-checked"), "true")
      const save = button(again, "Save")
      assert.equal(await save.isDisabled(), true)
      await pickSome(again, "Guest")
      assert.equal(await save.isEnabled(), true)
      await whole.click()
      assert.equal(await save.isDisabled(), true, "whole again is where it began")
      /* A network let go and taken back has what it had. */
      await networksOf(again).click()
      const row = opened(page).getByRole("option", { name: /^Default/ })
      await row.click()
      assert.equal(await scopeBlock(again, "br0").count(), 0)
      await row.click()
      await stands(again, "br0", [".51–.127"], "kept for a second thought")
      await page.keyboard.press("Escape")
      await closed(page)
      assert.equal(await save.isDisabled(), true)
    } finally { await close() }
  })

  test("its own part is not taken in its Settings, and a part another took meanwhile is refused", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await settingsOf(page, "Office")
      await stands(dialog, "br0", [".10–.50"], "its own")
      assert.deepEqual(await takenOn(dialog, "br0"), ["Streaming .128–.255"])
      assert.deepEqual(await all(pillsOn(dialog, "br0")), [".0–.9", ".51–.127", "Everyone else"])
      await pillsOn(dialog, "br0").nth(1).click()
      await stands(dialog, "br0", [".10–.127"], "what touches is one range")
      arrives("br0", ["192.168.1.100/32"])
      await dialog.getByText("Some clients already use another connection", { exact: true }).waitFor()
      await button(dialog, "Save").click()
      assert.equal(requests("PUT", "api/slots/office").length, 0, "not sent")
    } finally { await close() }
  })
})

describe("adding to a network", () => {
  test("Range takes two ends, adds what is free of them, and says what stays with whom", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Default/)
      await allowBox(dialog).click()
      const menu = opened(page)
      const row = menu.locator("[data-slot=range-row]")
      const [first, last] = ["First address", "Last address"].map((name) => row.getByLabel(name, { exact: true }))
      const add = button(row, "Add range")
      await add.click()
      assert.equal(await focused(first), true, "an empty one asks for its first end")
      await first.fill("99")
      await last.fill("60")
      await add.click()
      await row.getByText("Enter addresses from 0 to 255, the lower one first.", { exact: true }).waitFor()
      await last.fill("300")
      await last.press("Enter")
      await row.getByText("Enter addresses from 0 to 255, the lower one first.", { exact: true }).waitFor()
      await first.fill("40")
      await last.fill("99")
      await last.press("Enter")
      await stands(dialog, "br0", [".51–.99"], "what is free of it")
      await menu.getByText("Office keeps 11", { exact: true }).waitFor()
      assert.deepEqual([await first.inputValue(), await last.inputValue(), await focused(first)], ["", "", true], "ready for the next")
      await first.fill("60")
      await last.fill("70")
      await add.click()
      await row.getByText("Already added", { exact: true }).waitFor()
      await first.fill("10")
      await last.fill("20")
      await add.click()
      await row.getByText("192.168.1.10–.20 is already in Office (192.168.1.10–.50)", { exact: true }).waitFor()
      await stands(dialog, "br0", [".51–.99"], "nothing more was added")
    } finally { await close() }
  })

  test("what is typed is a client, an address, a prefix or a range, and what can't be added says why", async () => {
    seedNetworks(daemon)
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Default/)
      await allowBox(dialog).click()
      const menu = opened(page)
      const search = menu.locator("[cmdk-input]")
      await menu.getByRole("option", { name: /Apple TV/ }).waitFor()
      for (const [typed, why] of [
        ["192.168.1.14", "192.168.1.14 is already in Office (192.168.1.10–.50)"], ["10-50", "192.168.1.10–.50 is already in Office"],
        ["192.168.20.8", "192.168.20.8 is on IoT"], ["130-140", "192.168.1.130–.140 is already in Streaming (192.168.1.128–.255)"],
      ]) {
        await search.fill(typed)
        await menu.getByText(why, { exact: true }).waitFor()
        await search.press("Enter")
        assert.deepEqual(await chipsOn(dialog, "br0"), [], typed)
      }
      await search.fill("40-60")
      const add = menu.getByRole("option", { name: /^Add / })
      assert.equal(await words(add), "Add 192.168.1.40–.60 10 IPs · Office keeps 11")
      await add.click()
      await stands(dialog, "br0", [".51–.60"], "the free part")
      await menu.getByText("Office keeps 11", { exact: true }).waitFor()
      await search.fill("55")
      await search.fill("51-60")
      assert.equal(await words(add), "Add 192.168.1.51–.60 Already added")
      assert.equal(await add.getAttribute("aria-disabled"), "true")
      await search.fill("kitchen")
      assert.deepEqual(await all(menu.getByRole("option")), ["Kitchen speaker 192.168.1.71"])
      await search.press("Enter")
      await stands(dialog, "br0", [".51–.60", "Kitchen speaker .71"], "Enter takes the client found")
      await search.fill("zzz")
      await menu.getByText("No match", { exact: true }).waitFor()
      await search.fill("")
      await pasteAllow(page, "192.168.1.64/29, 192.168.1.104 nonsense 192.168.1.20")
      await until(async () => (await search.inputValue()) === "nonsense, 192.168.1.20", "what couldn't be added stays in the search")
      await stands(dialog, "br0", [".51–.60", ".64–.71", "Apple TV .104"], "a client in a range is part of it")
    } finally { await close() }
  })

  test("a list past its 64 entries is refused where it was pressed, and what fits is not", async () => {
    /* Every hole splits what is left, so Everyone else around these takes far more than 64 prefixes. */
    const scattered = Array.from({ length: 30 }, (_, i) => `192.168.30.${8 * i + 5}/32`)
    seedNetworks(daemon)
    seedNetworks(daemon, { more: [network(daemon, "many", "Many", ["br30"], scattered)] })
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Guest/)
      const refusal = /^That needs \d+ entries, 64 at most\. Use fewer or rounder ranges\.$/
      const block = scopeBlock(dialog, "br30")
      assert.deepEqual(await all(pillsOn(dialog, "br30")), ["Everyone else 226"])
      await pillsOn(dialog, "br30").click()
      await block.getByText(refusal).waitFor()
      assert.deepEqual(await chipsOn(dialog, "br30"), [])
      await networksOf(dialog).click()
      const every = opened(page).getByRole("option", { name: /^Everyone else/ })
      await every.click()
      await every.getByText(refusal).waitFor()
      assert.equal(await every.getAttribute("aria-checked"), "false")
      await page.keyboard.press("Escape")
      await closed(page)
      await allowBox(dialog).click()
      const search = opened(page).locator("[cmdk-input]")
      await search.fill("0-255")
      await search.press("Enter")
      await opened(page).getByText(refusal).waitFor()
      assert.equal(await search.inputValue(), "0-255", "what was typed stays")
      await search.fill("240-255")
      await search.press("Enter")
      await page.keyboard.press("Escape")
      await closed(page)
      await stands(dialog, "br30", [".240–.255"], "a rounder one is taken")
      assert.equal(await block.getByText(refusal).count(), 0)
      await button(dialog, "Create").click()
      await dialog.waitFor({ state: "hidden" })
      assert.deepEqual(allowed(), ["192.168.30.240/28"])
    } finally { await close() }
  })

  test("with no key for UniFi's clients it takes addresses, and names no one", async () => {
    seedNetworks(daemon, { unifiTrouble: "noKey" })
    const { page, close } = await open("")
    try {
      const dialog = await newOn(page, /^Home/)
      assert.equal(await cardWords(scopeBlock(dialog, "br40").locator("[data-slot=taken]").getByText("Kids")), "192.168.40.14\n192.168.40.20\n192.168.40.23\n192.168.40.88")
      await allowBox(dialog).click()
      const search = opened(page).getByPlaceholder("IP or range", { exact: true })
      await search.fill("100-103")
      await search.press("Enter")
      await stands(dialog, "br40", [".100–.103"], "a range needs no names")
      assert.equal(requests("GET", "api/unifi/clients").length, 0)
    } finally { await close() }
  })
})

describe("on a phone, in both languages", () => {
  /** What is wider than its place, on the page and in every box a dialog or a menu holds. */
  const spills = (page) => page.evaluate(() => {
    const doc = document.documentElement
    return [...document.querySelectorAll("[role=dialog], [data-slot=scope-card], [data-slot=scope-block], [data-slot=allow-box], [data-slot=free] button, [data-slot=popover-content], [cmdk-list], [cmdk-item], [data-slot=range-row], [data-tile], [data-slot=tile-scope]")]
      .filter((el) => { const { left, right, width } = el.getBoundingClientRect(); return width > 0 && (el.scrollWidth > el.clientWidth + 1 || left < 0 || right > doc.clientWidth + 1) })
      .map((el) => `${el.dataset.slot ?? el.tagName}: ${el.innerText}`.replace(/\s+/g, " ")).concat(doc.scrollWidth > doc.clientWidth ? [`the page is ${doc.scrollWidth}px wide`] : [])
  })

  for (const locale of ["en-US", "ru-RU"]) test(`the networks, their blocks and the client list fit 320px and 360px in ${locale}`, async () => {
    const ru = locale === "ru-RU"
    seedNetworks(daemon)
    const { page, close } = await open("", { width: 360, height: 800, touch: true, locale })
    const fits = async (what) => {
      await page.evaluate(() => Promise.all([document.fonts.ready, ...document.getAnimations().map((a) => a.finished.catch(() => {}))]))
      for (const width of [320, 360]) {
        await page.setViewportSize({ width, height: 800 })
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
        assert.deepEqual(await spills(page), [], `${what} at ${width}px`)
        if (what === "the networks") await statuses(width)
        if (what === "the clients") await range(width)
      }
    }
    /* Each status stands at its row's end, on the line its network's name starts. */
    const statuses = async (width) => {
      const rows = await opened(page).locator("[data-slot=network-status]").evaluateAll((els) => els.map((el) => {
        const line = document.createRange()
        line.selectNodeContents(el.previousElementSibling)
        const [name, status] = [line.getClientRects()[0], el.getBoundingClientRect()]
        const first = document.createRange()
        first.selectNodeContents(el)
        return { words: el.innerText, off: Math.abs(first.getClientRects()[0].top - name.top), right: Math.round(status.right), clear: name.right <= status.left }
      }))
      assert.deepEqual(rows.map((row) => row.words), ru ? ["Общая", "Занята · Cameras", "Свободна", "Общая", "Общая", "Общая"] : ["Shared", "Full · Cameras", "Free", "Shared", "Shared", "Shared"])
      assert.ok(rows.every((row) => row.off <= 1 && row.right === rows[0].right && row.clear), `${width}px: ${JSON.stringify(rows)}`)
    }
    const range = async (width) => {
      const parts = await opened(page).locator("[data-slot=range-row]").evaluate((row) => [...row.children].filter((el) => el.offsetWidth > 0).map((el) => { const { top, bottom } = el.getBoundingClientRect(); return (top + bottom) / 2 }))
      assert.ok(parts.length >= 5 && parts.every((mid) => Math.abs(mid - parts.at(-1)) <= 3), `the range stands on one line at ${width}px: ${parts}`)
      assert.equal(await opened(page).locator("[data-slot=range-row]").getByText(ru ? "Диапазон" : "Range", { exact: true }).isVisible(), false, "with no room for its word")
    }
    try {
      await page.locator("[data-slot=add-connection]").tap()
      await page.locator("[data-add=smartDns]").tap()
      const dialog = page.getByRole("dialog", { includeHidden: true })
      await networksOf(dialog).tap()
      await fits("the networks")
      for (const name of [/^Default/, /^Guest/, /^Home/, /^Campus/, /^Plant/]) await opened(page).getByRole("option", { name }).tap()
      await fits("what is free of them")
      await page.keyboard.press("Escape")
      await closed(page)
      await fits("their blocks")
      for (const bridge of ["br0", "br40", "br50", "br60"]) await pillsOn(dialog, bridge).last().tap()
      await fits("their chips")
      await allowBoxOf(dialog, "br0").tap()
      await opened(page).getByText("Apple TV").waitFor()
      await fits("the clients")
    } finally { await close() }
  })

  const allowBoxOf = (dialog, bridge) => scopeBlock(dialog, bridge).locator("[data-part=matches]")

  for (const locale of ["en-US", "ru-RU"]) test(`a tile says its part in four bands of one height, in ${locale}`, async () => {
    const ru = locale === "ru-RU"
    seedNetworks(daemon)
    const more = [
      network(daemon, "mixed", "Mixed", ["br0", "br30"], [...allowOf("192.168.1.51", "192.168.1.99"), "192.168.30.0/24"]), network(daemon, "some", "Some", ["br0"], [...allowOf("192.168.1.0", "192.168.1.9"), "192.168.1.104/32", "192.168.1.112/32"]),
      network(daemon, "rest", "Rest", ["br40"], [...allowOf("192.168.40.89", "192.168.40.255")]),
    ]
    seedNetworks(daemon, { more })
    for (const [touch, height] of [[false, 157], [true, 177]]) {
      const { page, close } = await open("", { width: 1280, height: 900, touch, locale })
      try {
        await tile(page, "Rest").or(page.locator("[data-tile=rest]")).first().waitFor()
        await page.evaluate(() => document.fonts.ready)
        const part = (id) => words(page.locator(`[data-tile=${id}] [data-slot=tile-networks]`))
        assert.deepEqual(await Promise.all(["office", "cams", "kids", "lab", "plcs", "mixed", "some", "rest"].map(part)), [
          "Default .10–.50", "IoT · br20", ru ? "Home 4 устройства" : "Home 4 devices", "Campus .3.0–.3.255", ru ? "Plant .10.0–.10.255 + 3 устройства" : "Plant .10.0–.10.255 + 3 devices",
          "Default .51–.99, Guest", ru ? "Default .0–.9 + 2 устройства" : "Default .0–.9 + 2 devices", "Home .89–.255",
        ])
        for (const width of [1280, 360, 320]) {
          await page.setViewportSize({ width, height: 900 })
          await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
          const sizes = await page.locator("[data-ingress=smartDns]").evaluateAll((tiles) => tiles.map((el) => [el.dataset.tile, el.offsetHeight, el.querySelector("[data-slot=tile-scope]").offsetHeight]))
          assert.deepEqual(sizes, sizes.map(([id]) => [id, height, 28]), `${width}px`)
          assert.equal(sizes.length, 9)
          assert.deepEqual(await spills(page), [], `${width}px`)
        }
      } finally { await close() }
    }
  })
})
