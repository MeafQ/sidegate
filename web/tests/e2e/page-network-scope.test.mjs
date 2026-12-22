// Who a Network connection takes: the one box of its networks and clients, the popover's tabs, map and list that fill it, and the same
// words on the tile.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { addAllow, allowBox, chips, closePicker, networkTab, pasteAllow, wholeNetwork } from "./allow-field.mjs"
import { allowOf, network, NETWORKS, seedNetworks } from "./network-seed.mjs"
import { cardWords, chooseConnection, creates, daemon, open, opened, pressOver, requests, servePage, tile, until } from "./page-harness.mjs"

servePage()

const flat = (text) => text.replace(/\s+/g, " ").trim()
const words = async (locator) => flat(await locator.innerText())
const all = async (locator) => (await locator.allInnerTexts()).map(flat)
const button = (dialog, name) => dialog.getByRole("button", { name, exact: true })
/** Waits until the box holds these chips. */
async function stands(dialog, want, why) {
  await until(async () => JSON.stringify(await all(chips(dialog))) === JSON.stringify(want), why, 5000).catch(() => {})
  assert.deepEqual(await all(chips(dialog)), want, why)
}
const picks = (page) => opened(page).locator("[data-slot=map-picks] button")
const readout = (page) => opened(page).locator("[data-slot=map-readout]")
const bar = (page) => opened(page).locator("[data-slot=subnet-bar]")
const search = (page) => opened(page).locator("[cmdk-input]")
const said = (page, text) => opened(page).getByText(text, { exact: true }).waitFor()
/** A bar's parts as [whose, first address, how many], and a tick by its width in pixels. */
const drawn = (page) => bar(page).locator("[data-part]").evaluateAll((parts) => parts.map((el) => (el.dataset.tick ? [el.dataset.part, "tick", el.offsetWidth]
  : [el.dataset.part, Math.round(parseFloat(el.style.left) * 2.56), Math.round(parseFloat(el.style.width) * 2.56)])))
/** The middle of an address on a /24's bar, on the page. */
async function placeOf(page, last) {
  const { x, y, width, height } = await bar(page).boundingBox()
  assert.ok(width > 100)
  return [x + (width * (last + 0.5)) / 256, y + Math.min(height, 14) / 2]
}

async function newOne(page) {
  await chooseConnection(page, "Network")
  return page.getByRole("dialog", { name: "New network", exact: true, includeHidden: true })
}
/** A new Network connection's dialog, its popover open on `bridge`. */
async function newOn(page, bridge) {
  const dialog = await newOne(page)
  await allowBox(dialog).click()
  await networkTab(page, bridge).click()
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
async function withPage(run, options) {
  const { page, close } = await open("", options)
  try { await run(page) } finally { await close() }
}

describe("the networks' tabs", () => {
  test("each says how much of it is whose, one that is someone's whole can't be opened, and another keeps the popover and what was typed", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await allowBox(dialog).click()
    const tabs = opened(page).getByRole("tab")
    assert.deepEqual(await all(tabs), ["Default", "IoT · Cameras", "Guest Free", "Home 4 taken", "Campus", "Plant 259 taken"])
    assert.deepEqual(await tabs.evaluateAll((els) => els.map((el) => [el.getAttribute("aria-label"), el.disabled, el.querySelector("[data-slot=mini-bar]") !== null])), [
      ["Default · Shared · Office .10–.50 · Streaming .128–.255", false, true], ["IoT · Full · Cameras", true, false], ["Guest · Free", false, false],
      ["Home · Shared · Kids 4 devices", false, false], ["Campus · Shared · Lab .3.0–.3.255", false, true], ["Plant · Shared · PLCs .10.0–.10.255 + 3 devices", false, false],
    ])
    assert.equal(await networkTab(page, "br20").getAttribute("title"), "IoT · Full · Cameras")
    assert.equal(await networkTab(page, "br0").getAttribute("aria-selected"), "true")
    await search(page).fill("192.168.30.7")
    await said(page, "192.168.30.7 is on Guest")
    await networkTab(page, "br30").click()
    await opened(page).getByRole("option", { name: "Add 192.168.30.7" }).waitFor()
    await search(page).press("Enter")
    await stands(dialog, ["Guest .7"], "on its own tab it is added")
    /* By the keys alone. */
    await networkTab(page, "br30").focus()
    await page.keyboard.press("ArrowRight")
    await until(() => networkTab(page, "br40").evaluate((el) => el === document.activeElement), "the next tab has the keys")
    await page.keyboard.press("Enter")
    assert.equal(await networkTab(page, "br40").getAttribute("aria-selected"), "true")
    await networkTab(page, "br30").click()
    await wholeNetwork(page).click()
    await stands(dialog, ["Guest · All"], "the whole of it")
    assert.equal(await networkTab(page, "br30").locator("svg").count(), 1, "a check on its tab")
    await wholeNetwork(page).click()
    await stands(dialog, ["Guest .7"], "a second thought gets back what it had")
  }))

  test("a gateway with one network has no tabs, and its chips don't name it", () => withPage(async (page) => {
    seedNetworks(daemon, { without: ["office", "stream", "cams", "kids", "lab", "plcs"] })
    daemon.setGateway({ interfaces: [NETWORKS[0]] })
    await page.reload()
    const dialog = await newOne(page)
    await stands(dialog, ["Default · All"], "the one network is offered")
    await allowBox(dialog).click()
    assert.equal(await opened(page).getByRole("tab").count(), 0)
    assert.deepEqual(await drawn(page), [["mine", 0, 256]])
    assert.equal(await words(readout(page)), "Whole network")
    await search(page).fill("60-80")
    await opened(page).getByRole("option", { name: "Only 192.168.1.60–.80" }).waitFor()
    await search(page).press("Enter")
    await opened(page).getByRole("option", { name: /Apple TV/ }).click()
    await stands(dialog, [".60–.80", "Apple TV .104"], "narrowed to them")
    /* A subnet wider than the network is kept as it was written. */
    await pasteAllow(page, "192.168.0.0/16, 10.4.0.1")
    await stands(dialog, [".60–.80", "Apple TV .104", "10.4.0.1/32", "192.168.0.0/16"], "never cut to the network")
    await closePicker(page)
    for (const cidr of ["10.4.0.1/32", "192.168.0.0/16"]) await button(dialog, `Remove ${cidr}`).click()
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(allowed(), [...allowOf("192.168.1.60", "192.168.1.80"), "192.168.1.104/32"].toSorted())
  }))

  test("a network that came to be taken whole can be let go, and not taken again", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br30")
    await wholeNetwork(page).click()
    await closePicker(page)
    arrives("br30", [])
    await dialog.getByText("Late already routes Guest", { exact: true }).waitFor()
    await button(dialog, "Remove Guest · All").click()
    await dialog.getByText("Required", { exact: true }).waitFor()
    await allowBox(dialog).click()
    assert.equal(await networkTab(page, "br30").isDisabled(), true)
    assert.equal(await words(networkTab(page, "br30")), "Guest · Late")
  }))
})

describe("the map", () => {
  test("a free part is claimed where it is pressed, an own one let go, and pointing says whose each is", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br0")
    assert.equal(await wholeNetwork(page).count(), 0, "no Whole network where others have a part")
    assert.deepEqual(await drawn(page), [["free", 0, 10], ["taken", 10, 41], ["free", 51, 77], ["taken", 128, 128]])
    assert.deepEqual(await all(opened(page).locator("[data-slot=map-legend] > span")), ["Office .10–.50", "Streaming .128–.255"])
    const inks = await bar(page).locator("[data-part=taken]").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor))
    assert.equal(new Set(inks).size, 2, "each owner's own colour")
    assert.deepEqual(await all(picks(page)), [".0–.9", ".51–.127", "Everyone else (87)"])
    assert.equal(await words(readout(page)), "87 free")

    const spot = await placeOf(page, 90)
    await page.mouse.move(...await placeOf(page, 30))
    assert.equal(await words(readout(page)), "Office .10–.50 · 41 IPs")
    await page.mouse.move(...spot)
    assert.equal(await words(readout(page)), "Free .51–.127 · 77 IPs · click to claim")
    await page.mouse.click(...spot)
    await stands(dialog, ["Default .51–.127"], "one press")
    assert.equal(await words(readout(page)), "Yours .51–.127 · 77 IPs · click to remove")
    assert.deepEqual((await drawn(page))[2], ["mine", 51, 77])
    assert.deepEqual(await all(picks(page)), [".0–.9"], "only what is left")
    await page.mouse.click(...spot)
    await stands(dialog, [], "and pressed again it is free")

    /* One stop for the keys, and the arrows between the parts. */
    const part = (n) => bar(page).locator("[data-part]").nth(n)
    assert.equal(await bar(page).locator("[tabindex='0']").count(), 1)
    await part(0).focus()
    await page.keyboard.press("ArrowRight")
    assert.equal(await words(readout(page)), "Office .10–.50 · 41 IPs")
    await page.keyboard.press("ArrowRight")
    assert.equal(await part(2).getAttribute("aria-label"), "Free · .51–.127 · 77 IPs · click to claim")
    await page.keyboard.press("Enter")
    await stands(dialog, ["Default .51–.127"], "Enter claims it")
    await picks(page).click()
    await stands(dialog, ["Default .0–.9", "Default .51–.127"], "the last of it")
    assert.equal(await picks(page).count(), 0)
    assert.equal(await words(readout(page)), "Nothing left")
    await closePicker(page)
    await until(() => allowBox(dialog).evaluate((el) => el === document.activeElement), "Escape gives the keys back to the box")

    for (const label of ["Remove 192.168.1.0–.9", "Remove 192.168.1.51–.127"]) await button(dialog, label).click()
    await dialog.getByText("Required", { exact: true }).waitFor()
    await pressOver(button(dialog, "Create"), allowBox(dialog))
    await allowBox(dialog).click()
    await networkTab(page, "br0").click()
    await picks(page).last().click()
    await closePicker(page)
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(allowed(), [...allowOf("192.168.1.0", "192.168.1.9"), ...allowOf("192.168.1.51", "192.168.1.127")].toSorted())
    assert.equal(await words(tile(page, "Default").locator("[data-slot=tile-networks]")), "Default .0–.9, .51–.127")
  }))

  test("single clients and a small range in a wide subnet are ticks, and leave one Everyone else", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br40")
    const ticks = async () => (await drawn(page)).filter(([, what]) => what === "tick")
    assert.deepEqual(await ticks(), Array(4).fill(["taken", "tick", 3]))
    assert.deepEqual(await all(picks(page)), ["Everyone else (252)"])
    await bar(page).locator("[data-part=taken]").first().hover()
    await until(async () => (await words(readout(page))) === "Kids Switch · .14", "a client by its name")
    await picks(page).click()
    await stands(dialog, ["Home .0–.255 (excl. 4)"], "never as the whole subnet")
    assert.equal(await networkTab(page, "br40").locator("[data-slot=mini-bar]").count(), 1)
    await networkTab(page, "br60").click()
    assert.deepEqual(await ticks(), Array(4).fill(["taken", "tick", 3]), "a /24 in a /16 is seen too")
    assert.equal(await words(bar(page)), ".0.0 .255.255")
    assert.deepEqual(await all(picks(page)), [".0.0–.9.255", ".11.0–.255.255", "Everyone else (65,277)"])
    await networkTab(page, "br50").click()
    assert.deepEqual(await all(picks(page)), [".0.0–.2.255"], "one stretch needs no Everyone else")
    await closePicker(page)
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.equal(await words(tile(page, "Home").locator("[data-slot=tile-networks]")), "Home .0–.255 (excl. 4)")
    const again = await settingsOf(page, "Home")
    await stands(again, ["Home .0–.255 (excl. 4)"], "as stored")
    assert.equal(await button(again, "Save").isDisabled(), true)
  }))

  test("a range is drawn on the bar while it is typed", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br0")
    const preview = bar(page).locator("[data-slot=map-preview]")
    const at = () => preview.evaluate((el) => [parseFloat(el.style.left) * 2.56, parseFloat(el.style.width) * 2.56].map(Math.round))
    await search(page).fill("60-")
    await said(page, "First and last address, like 50-99")
    assert.equal(await preview.count(), 0)
    await search(page).fill("60-80")
    assert.deepEqual(await at(), [60, 21])
    assert.equal(await words(readout(page)), ".60–.80 · 21 IPs")
    assert.deepEqual(await all(opened(page).getByRole("option")), ["Add 192.168.1.60–.80 21 IPs", "Kitchen speaker 192.168.1.71"], "the clients in it")
    await stands(dialog, [], "nothing is taken yet")
    await search(page).fill("60-90")
    assert.deepEqual(await at(), [60, 31])
    await search(page).press("Enter")
    await stands(dialog, ["Default .60–.90"], "Enter adds it")
    assert.equal(await preview.count(), 0)
    assert.deepEqual((await drawn(page))[3], ["mine", 60, 31])
    assert.equal(await opened(page).locator("[data-slot=menu-footer]").count(), 0, "a range has no other place to be typed")
  }))
})

describe("what the box holds", () => {
  test("a range and two devices, typed and ticked, come back in Settings as they were, with nothing to save", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br0")
    const menu = opened(page)
    await menu.getByRole("group", { name: "Fixed IP" }).getByRole("option", { name: /Apple TV/ }).waitFor()
    assert.deepEqual(await all(menu.locator("[cmdk-group-heading]")), ["Fixed IP", "Dynamic IP · IP may change", "In Office", "In Streaming"], "what others have comes last")
    assert.equal(await menu.getByRole("group", { name: "In Streaming" }).getByRole("option", { name: /Kids iPad/ }).getAttribute("aria-disabled"), "true")
    await search(page).fill("51-99")
    await search(page).press("Enter")
    assert.equal(await menu.getByRole("option", { name: /Doorbell/ }).getAttribute("aria-checked"), "true", "a client in the range is in")
    for (const name of [/Apple TV/, /iPhone/]) await menu.getByRole("option", { name }).click()
    await closePicker(page)
    const mine = ["Default .51–.99", "Apple TV .104", "iPhone .112"]
    await stands(dialog, mine, "devices by name")
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(allowed(), [...allowOf("192.168.1.51", "192.168.1.99"), "192.168.1.104/32", "192.168.1.112/32"].toSorted())
    const networks = tile(page, "Default").locator("[data-slot=tile-networks]")
    assert.deepEqual([await words(networks), await cardWords(networks)], ["Default .51–.99 + 2 devices", "Default · br0\n192.168.1.51–.99, .104, .112"])

    const again = await settingsOf(page, "Default")
    await stands(again, mine, "as stored")
    assert.equal(await allowBox(again).evaluate((el) => el === document.activeElement), true, "an Enter as it opens takes nothing out")
    const save = button(again, "Save")
    assert.equal(await save.isDisabled(), true, "nothing changed")
    await button(again, "Remove Apple TV · 192.168.1.104").click()
    assert.equal(await save.isEnabled(), true)
    /* One let go out of the middle of the range, and taken back. */
    await allowBox(again).click()
    for (const name of [/Apple TV/, /Doorbell/, /Doorbell/]) await opened(page).getByRole("option", { name }).click()
    await closePicker(page)
    await stands(again, mine, "put back")
    assert.equal(await save.isDisabled(), true, "ended where it began")
    await page.keyboard.press("Escape")
    await again.waitFor({ state: "detached" })
    assert.equal(await page.getByRole("alertdialog").count(), 0, "so closing asks nothing")
    assert.equal(requests("PUT", "api/slots/" + creates()[0].path.split("/").at(-1)).length, 1)
  }))

  test("part of one network and all of another are one list, which keeps the other's subnet while the gateway loses it", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br0")
    await button(opened(page), "Add 192.168.1.51–.127").click()
    await networkTab(page, "br30").click()
    await wholeNetwork(page).click()
    await closePicker(page)
    await stands(dialog, ["Default .51–.127", "Guest · All"], "both in one box")
    await dialog.getByRole("combobox", { name: "Exit", exact: true }).click()
    await opened(page).locator('[data-value="server:l-ams"]').click()
    assert.equal(await words(dialog.locator("[id$='scope-ipv6']")), "IPv6 traffic on Default and Guest stays on UniFi.")
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Mixed")
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    const stored = [...allowOf("192.168.1.51", "192.168.1.127"), "192.168.30.0/24"].toSorted()
    assert.deepEqual(allowed(), stored)
    const networks = tile(page, "Mixed").locator("[data-slot=tile-networks]")
    assert.deepEqual([await words(networks), await cardWords(networks)], ["Default .51–.127, Guest", "Default · br0\n192.168.1.51–.127\nGuest · br30\n192.168.30.1"])

    const again = await settingsOf(page, "Mixed")
    await stands(again, ["Default .51–.127", "Guest · All"], "as stored")
    const save = button(again, "Save")
    assert.equal(await save.isDisabled(), true)
    await addAllow(page, again, "192.168.1.5", "br0")
    daemon.changeHost({ interfaces: NETWORKS.filter((at) => at.name !== "br30") })
    await stands(again, ["Default .51–.127", "Default .5", "br30 · not found"], "one the gateway lost stays to be let go")
    await save.click()
    await again.waitFor({ state: "hidden" })
    const { ingress } = JSON.parse(requests("PUT", "api/slots/" + creates()[0].path.split("/").at(-1)).at(-1).body)
    assert.deepEqual([ingress.interfaces, ingress.allow], [["br0", "br30"], [...stored, "192.168.1.5/32"].toSorted()])
  }))

  test("its own part is not taken in its Settings, and a part another took meanwhile is refused", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await settingsOf(page, "Office")
    await stands(dialog, ["Default .10–.50"], "its own")
    await allowBox(dialog).click()
    assert.deepEqual(await all(opened(page).locator("[data-slot=map-legend] > span")), ["Streaming .128–.255", "Yours"])
    assert.deepEqual(await all(picks(page)), [".0–.9", ".51–.127", "Everyone else (87)"])
    await picks(page).nth(1).click()
    await closePicker(page)
    await stands(dialog, ["Default .10–.127"], "what touches is one range")
    arrives("br0", ["192.168.1.100/32"])
    await dialog.getByText("Some clients already use another connection", { exact: true }).waitFor()
    await button(dialog, "Save").click()
    assert.equal(requests("PUT", "api/slots/office").length, 0, "not sent")
  }))
})

describe("what is typed", () => {
  test("is a client, an address, a prefix or a range, and what can't be added says why", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br0")
    const menu = opened(page)
    const input = search(page)
    await menu.getByRole("option", { name: /Apple TV/ }).waitFor()
    for (const [typed, why] of [
      ["192.168.1.14", "192.168.1.14 is already in Office (192.168.1.10–.50)"], ["10-50", "192.168.1.10–.50 is already in Office"],
      ["192.168.20.8", "192.168.20.8 is on IoT"], ["130-140", "192.168.1.130–.140 is already in Streaming (192.168.1.128–.255)"],
      ["192.168.0.0/16", "192.168.0.0/16 also covers IoT"], ["192.168.1.120-192.168.2.9", "Streaming already has part of 192.168.1.120–192.168.2.9"],
    ]) {
      await input.fill(typed)
      await said(page, why)
      await input.press("Enter")
      assert.deepEqual(await all(chips(dialog)), [], typed)
    }
    await input.fill("40-60")
    const add = menu.getByRole("option", { name: /^Add / })
    assert.equal(await words(add), "Add 192.168.1.40–.60 10 IPs · Office keeps 11")
    await add.click()
    await stands(dialog, ["Default .51–.60"], "the free part")
    await said(page, "Office keeps 11")
    await input.fill("51-60")
    assert.equal(await words(add), "Add 192.168.1.51–.60 Already added")
    assert.equal(await add.getAttribute("aria-disabled"), "true")
    await input.fill("kitchen")
    assert.deepEqual(await all(menu.getByRole("option")), ["Kitchen speaker 192.168.1.71"])
    await input.press("Enter")
    await stands(dialog, ["Default .51–.60", "Kitchen speaker .71"], "Enter takes the client found")
    await input.fill("zzz")
    await said(page, "No match")
    await input.fill("")
    await pasteAllow(page, "192.168.1.64/29, 192.168.1.104 nonsense 192.168.1.20 192.168.0.0/16")
    await until(async () => (await input.inputValue()) === "nonsense, 192.168.1.20, 192.168.0.0/16", "what couldn't be added stays in the search")
    await stands(dialog, ["Default .51–.60", "Default .64–.71", "Apple TV .104"], "a client in a range is part of it")
  }))

  test("a list past its 64 entries is refused in the popover, and what fits is not", () => withPage(async (page) => {
    /* Every hole splits what is left, so Everyone else around these takes far more than 64 prefixes. */
    const scattered = Array.from({ length: 30 }, (_, i) => `192.168.30.${8 * i + 5}/32`)
    seedNetworks(daemon)
    seedNetworks(daemon, { more: [network(daemon, "many", "Many", ["br30"], scattered)] })
    const dialog = await newOn(page, "br30")
    const refusal = opened(page).getByText(/^That needs \d+ entries, 64 at most\. Use fewer or rounder ranges\.$/)
    assert.deepEqual(await all(picks(page)), ["Everyone else (226)"])
    await picks(page).click()
    await refusal.waitFor()
    assert.deepEqual(await all(chips(dialog)), [])
    await search(page).fill("0-255")
    assert.equal(await refusal.count(), 0, "a refusal is of the last press")
    await search(page).press("Enter")
    await refusal.waitFor()
    assert.equal(await search(page).inputValue(), "0-255", "what was typed stays")
    await search(page).fill("240-255")
    await search(page).press("Enter")
    await closePicker(page)
    await stands(dialog, ["Guest .240–.255"], "a rounder one is taken")
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(allowed(), ["192.168.30.240/28"])
  }))

  test("with no key for UniFi's clients it takes addresses, and names no one", () => withPage(async (page) => {
    seedNetworks(daemon, { unifiTrouble: "noKey" })
    const dialog = await newOn(page, "br40")
    await bar(page).locator("[data-part=taken]").first().hover()
    await until(async () => (await words(readout(page))) === "Kids .14", "by its address")
    const input = opened(page).getByPlaceholder("IP or range like 60-80", { exact: true })
    await input.fill("100-103")
    await input.press("Enter")
    await stands(dialog, ["Home .100–.103"], "a range needs no names")
    assert.equal(requests("GET", "api/unifi/clients").length, 0)
  }))
})

describe("on a phone, in both languages", () => {
  /** What is wider than its place, on the page and in every box a dialog or a menu holds. The tabs alone scroll sideways. */
  const spills = (page) => page.evaluate(() => {
    const doc = document.documentElement
    return [...document.querySelectorAll("[role=dialog], [data-slot=allow-box], [data-chip] > span, [data-slot=popover-content], [data-slot=scope-map], [data-slot=map-readout], [data-slot=map-legend], [data-slot=map-picks] button, [data-slot=subnet-bar], [cmdk-list], [cmdk-item], [data-tile], [data-slot=tile-scope]")]
      .filter((el) => { const { left, right, width } = el.getBoundingClientRect(); return width > 0 && (el.scrollWidth > el.clientWidth + 1 || left < 0 || right > doc.clientWidth + 1) })
      .map((el) => `${el.dataset.slot ?? el.tagName}: ${el.innerText}`.replace(/\s+/g, " ")).concat(doc.scrollWidth > doc.clientWidth ? [`the page is ${doc.scrollWidth}px wide`] : [])
  })

  for (const locale of ["en-US", "ru-RU"]) test(`the box, the tabs, every map and the clients fit 320px and 360px in ${locale}`, () => withPage(async (page) => {
    const ru = locale === "ru-RU"
    seedNetworks(daemon)
    daemon.changeHost({ interfaces: [...NETWORKS, ...[70, 80].map((n) => ({ name: `br${n}`, network: `Workshop ${n}`, address: `192.168.${n}.1`, prefix: `192.168.${n}.0/24`, ipv6: false }))] })
    const fits = async (what) => {
      await page.evaluate(() => Promise.all([document.fonts.ready, ...document.getAnimations().map((a) => a.finished.catch(() => {}))]))
      for (const width of [320, 360]) {
        await page.setViewportSize({ width, height: 800 })
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
        assert.deepEqual(await spills(page), [], `${what} at ${width}px`)
      }
    }
    await page.locator("[data-slot=add-connection]").tap()
    await page.locator("[data-add=smartDns]").tap()
    const dialog = page.getByRole("dialog", { includeHidden: true })
    await allowBox(dialog).tap()
    await opened(page).getByText("Apple TV").waitFor()
    const placeholder = await search(page).evaluate((el) => { const c = document.createElement("canvas").getContext("2d"); c.font = getComputedStyle(el).font; return [c.measureText(el.placeholder).width, el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft)] })
    assert.ok(placeholder[0] <= placeholder[1], `the search says all of what it takes: ${placeholder}`)
    const strip = opened(page).getByRole("tablist")
    assert.ok(await strip.evaluate((el) => el.scrollWidth > el.clientWidth && el.scrollHeight <= el.clientHeight), "the tabs scroll sideways alone")
    const free = await bar(page).locator("[data-part=free]").nth(1).evaluate((el) => parseFloat(getComputedStyle(el, "::after").height))
    assert.ok(free >= 44, "a finger has 44px of a part")
    for (const bridge of ["br0", "br30", "br40", "br50", "br60", "br80"]) {
      await networkTab(page, bridge).tap()
      const [tab, frame] = [await networkTab(page, bridge).boundingBox(), await strip.boundingBox()]
      assert.ok(tab.x >= frame.x - 1 && tab.x + tab.width <= frame.x + frame.width + 1, `${bridge}'s tab is in sight`)
      await fits(`${bridge} before`)
      await picks(page).last().tap()
      if (bridge === "br60") {
        await opened(page).getByText(ru ? /можно не больше 51/ : /51 at most/).waitFor()
        await fits("no room for the rest of Plant")
        await picks(page).first().tap()
      }
      await fits(`${bridge} after`)
    }
    await search(page).fill("60-80")
    await fits("what is typed")
    await closePicker(page)
    await stands(dialog, ["Default .0–.9", "Default .51–.127", ru ? "Guest · Вся" : "Guest · All", ru ? "Home .0–.255 (кроме 4)" : "Home .0–.255 (excl. 4)", "Campus .0.0–.2.255", "Plant .0.0–.9.255", ru ? "Workshop 80 · Вся" : "Workshop 80 · All"], "all in one box")
    await fits("the box")
  }, { width: 360, height: 800, touch: true, locale }))

  test("a short screen scrolls the map and keeps the clients in reach", () => withPage(async (page) => {
    seedNetworks(daemon)
    await newOn(page, "br0")
    const [popover, list] = [await opened(page).boundingBox(), await opened(page).locator("[cmdk-list]").boundingBox()]
    assert.ok(list.height >= 100 && list.y + list.height <= popover.y + popover.height + 1 && popover.y >= 0 && popover.y + popover.height <= 420, JSON.stringify([popover, list]))
  }, { width: 1280, height: 420 }))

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
