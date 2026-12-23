// Who a Network connection takes: a row for each of its networks, with its picker, bar, box of chips and list, and the same words on the tile.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { addAllow, addNetwork, allowBox, chips, closePicker, networkPicker, networkRow, pasteAllow, pickNetwork, removeRow, shares, wholeNetwork, withNetworks } from "./allow-field.mjs"
import { allowOf, network, NETWORKS, seedNetworks } from "./network-seed.mjs"
import { cardWords, chooseConnection, creates, daemon, ENGINES, open, opened, plusKeeps, pressOver, requests, servePage, tile, until } from "./page-harness.mjs"

servePage()

const flat = (text) => text.replace(/\s+/g, " ").trim()
const words = async (locator) => flat(await locator.innerText())
const all = async (locator) => (await locator.allInnerTexts()).map(flat)
const button = (dialog, name) => dialog.getByRole("button", { name, exact: true })
/** Waits until the rows hold these chips. */
async function stands(dialog, want, why) {
  await until(async () => JSON.stringify(await shares(dialog)) === JSON.stringify(want), why, 5000).catch(() => {})
  assert.deepEqual(await shares(dialog), want, why)
}
const rows = (dialog) => dialog.locator("[data-slot=network-row]")
const bridges = (dialog) => rows(dialog).evaluateAll((els) => els.map((el) => el.dataset.bridge ?? null))
const readout = (card) => card.locator("[data-slot=map-readout]")
const legend = (card) => card.locator("[data-slot=map-legend] > span")
const bar = (card) => card.locator("[data-slot=subnet-bar]")
const part = (card, whose) => bar(card).locator(`[data-span=${whose}]`)
const search = (page) => opened(page).locator("[cmdk-input]")
const said = (page, text) => opened(page).getByText(text, { exact: true }).waitFor()
const row = (page, value) => opened(page).locator(`[cmdk-item][data-value="${value}"]`)
const focused = (locator) => locator.evaluate((el) => el === document.activeElement)
/** A bar's parts as [whose, first address, how many], and a tick by its width in pixels. */
const drawn = (card) => bar(card).locator("[data-span]").evaluateAll((parts) => parts.map((el) => (el.dataset.tick ? [el.dataset.span, "tick", el.offsetWidth]
  : [el.dataset.span, Math.round(parseFloat(el.style.left) * 2.56), Math.round(parseFloat(el.style.width) * 2.56)])))
/** The middle of an address on a /24's bar, on the page. */
async function placeOf(card, last) {
  await bar(card).scrollIntoViewIfNeeded()
  const { x, y, width, height } = await bar(card).boundingBox()
  assert.ok(width > 100)
  return [x + (width * (last + 0.5)) / 256, y + Math.min(height, 14) / 2]
}
const still = (page) => page.evaluate(() => Promise.all([document.fonts.ready, ...document.getAnimations().map((a) => a.finished.catch(() => {}))]))

async function newOne(page) {
  await chooseConnection(page, "Network")
  const dialog = page.getByRole("dialog", { name: "New network", exact: true, includeHidden: true })
  await still(page)
  return dialog
}
/** A new Network connection's dialog on `bridge` and its row, its list of clients open. */
async function newOn(page, bridge) {
  const dialog = await newOne(page)
  await withNetworks(dialog, bridge)
  await allowBox(dialog, bridge).click()
  return [dialog, networkRow(dialog, bridge)]
}
async function settingsOf(page, name) {
  await tile(page, name).locator("[data-slot=smartdns-settings]").click()
  const dialog = page.getByRole("dialog", { name: `Settings of ${name}`, includeHidden: true })
  await dialog.waitFor()
  await still(page)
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
const workshops = (...ids) => ids.map((n) => ({ name: `br${n}`, network: `Workshop ${n}`, address: `192.168.${n}.1`, prefix: `192.168.${n}.0/24`, ipv6: false }))

/** Where each row, its picker, bar and box stand, and the buttons after them. */
const places = (dialog) => dialog.evaluate((el) => [...el.querySelectorAll("[data-slot=network-row], [data-slot=network-row] [role=combobox], [data-slot=subnet-bar], [data-slot=network-box], [data-slot=network-add]")]
  .map((at) => { const { top, bottom } = at.getBoundingClientRect(); return `${at.closest("[data-bridge]")?.dataset.bridge ?? ""} ${at.dataset.slot} ${top} ${bottom}` }))

describe("the networks' rows", () => {
  test("a new one starts with one blank row, whose picker says who has what of every network", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    assert.deepEqual([await all(rows(dialog)), await dialog.locator("[data-slot=network-box], [data-slot=subnet-bar], [data-slot=network-add], [data-part=remove-network]").count()], [["Select network…"], 0])
    assert.equal(await dialog.getByRole("checkbox").count(), 0)

    /* Create marks its picker alone, and an Enter there only opens the list. */
    await pressOver(button(dialog, "Create"), networkPicker(dialog))
    assert.deepEqual([await dialog.locator("[aria-invalid=true]").count(), await all(dialog.getByRole("alert"))], [1, ["Required"]])
    await page.keyboard.press("Enter")
    const options = opened(page).getByRole("option")
    assert.deepEqual(await all(options), [
      "Default 192.168.1.0/24 87 free", "IoT 192.168.20.0/24 Used by Cameras", "Guest 192.168.30.0/24 256 IPs", "Home 192.168.40.0/24 252 free", "Campus 10.50.0.0/22 768 free", "Plant 10.60.0.0/16 65,277 free",
    ])
    assert.deepEqual(await options.evaluateAll((els) => els.map((el) => [el.getAttribute("aria-disabled"), el.querySelectorAll("[data-slot=network-occupancy] > span > span").length])),
      [["false", 2], ["true", 0], ["false", 0], ["false", 4], ["false", 1], ["false", 4]], "who has what, in small")
    await search(page).fill("10.50")
    assert.deepEqual(await all(options), ["Campus 10.50.0.0/22 768 free"], "found by its subnet")
    await search(page).fill("guest")
    await page.keyboard.press("Enter")

    /* One no one else is on is taken whole, with nothing more to look at. */
    await stands(dialog, ["Guest All clients"], "picked")
    await until(() => focused(networkPicker(dialog, "br30")), "the picker has the keys back")
    assert.deepEqual([await dialog.getByRole("alert").count(), await bar(dialog).count(), await words(networkRow(dialog, "br30"))], [0, 0, "Guest 192.168.30.0/24 All clients — add to narrow… Guest"])
    assert.equal(await dialog.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Guest")
    assert.deepEqual([await removeRow(dialog, "br30").count(), await addNetwork(dialog).count()], [0, 1], "a lone row can't be removed")
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(JSON.parse(creates()[0].body).ingress, { kind: "smartDns", interfaces: ["br30"], allow: [] })
  }))

  test("an empty box is all clients of a network to itself, which chips narrow and the last one gone gives back", () => withPage(async (page) => {
    seedNetworks(daemon)
    const [dialog, guest] = await newOn(page, "br30")
    const menu = opened(page)
    const phone = menu.getByRole("option", { name: /Guest phone/ })
    await phone.waitFor()
    assert.deepEqual([await words(wholeNetwork(page)), await wholeNetwork(page).getAttribute("aria-current"), await phone.getAttribute("aria-checked")], ["All clients 192.168.30.0/24", "true", "false"])
    assert.equal(await menu.getByRole("option").first().getAttribute("data-value"), "whole")
    await still(page)
    const place = await phone.boundingBox()
    await phone.click()
    await stands(dialog, ["Guest Guest phone .41"], "a client narrows it")
    assert.deepEqual([await phone.boundingBox(), await bar(guest).count()], [place, 0], "and stays under the press")
    await wholeNetwork(page).click()
    await stands(dialog, ["Guest All clients"], "one press back")
    await phone.click()
    await phone.click()
    await stands(dialog, ["Guest All clients"], "and so does the last client let go")
    await phone.click()
    await closePicker(page)
    await until(() => focused(allowBox(dialog, "br30")), "Escape gives the keys back to the box")
    assert.deepEqual((await drawn(guest)).map(([whose]) => whose), ["free", "mine", "free"], "narrowed, it has a bar")

    /* Its last chip, by the × or the bar, and a press beside it take the bar away, and the box has the keys. */
    for (const how of ["×", "mine", "free"]) {
      if (how !== "×") await addAllow(page, dialog, "60-80", "br30")
      await (how === "×" ? button(dialog, "Remove Guest phone · 192.168.30.41") : part(guest, how).first()).focus()
      await page.keyboard.press("Enter")
      await stands(dialog, ["Guest All clients"], how)
      assert.equal(await bar(guest).count(), 0)
      await until(() => focused(allowBox(dialog, "br30")), `${how}: the box has the keys`)
    }
  }))

  test("a network others share starts with no one, must be given someone, and stays as its last chip goes", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await pickNetwork(dialog, "br0")
    const card = networkRow(dialog, "br0")
    const box = allowBox(dialog, "br0")
    assert.deepEqual([await words(box), await drawn(card)], ["Add clients or range… Default", [["free", 0, 10], ["taken", 10, 41], ["free", 51, 77], ["taken", 128, 128]]])
    assert.deepEqual([await dialog.getByRole("textbox", { name: "Name", exact: true }).inputValue(), await dialog.getByRole("alert").count()], ["Default", 0])
    const refuses = async () => {
      await pressOver(button(dialog, "Create"), box)
      assert.deepEqual([await dialog.locator("[aria-invalid=true]").count(), await all(dialog.getByRole("alert"))], [1, ["Pick at least one client or range"]])
    }
    await refuses()
    for (const how of ["×", "bar", "list"]) {
      await addAllow(page, dialog, "192.168.1.104", "br0")
      assert.equal(await dialog.getByRole("alert").count(), 0)
      if (how === "×") await button(dialog, "Remove Apple TV · 192.168.1.104").click()
      else if (how === "bar") await part(card, "mine").click()
      else {
        await box.click()
        await opened(page).getByRole("option", { name: /Apple TV/ }).click()
        await closePicker(page)
      }
      assert.deepEqual([await words(box), await dialog.getByRole("alert").count()], ["Add clients or range… Default", 0], how)
    }
    /* Beside a network that has someone it is refused as well, never left out. */
    await withNetworks(dialog, "br30")
    await refuses()
    await removeRow(dialog, "br0").click()
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(JSON.parse(creates()[0].body).ingress, { kind: "smartDns", interfaces: ["br30"], allow: [] })
  }))

  test("another network is a row more, blank one at a time, and a blank one is left out of what is sent", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await pickNetwork(dialog, "br30")
    await addNetwork(dialog).focus()
    await page.keyboard.press("Enter")
    await until(() => focused(networkPicker(dialog)), "the new row's picker has the keys")
    assert.deepEqual([await rows(dialog).count(), await addNetwork(dialog).count(), await dialog.locator("[data-part=remove-network]").count()], [2, 0, 2])
    await page.keyboard.press("Enter")
    const guest = opened(page).locator("[data-value=br30]")
    assert.deepEqual([await words(guest), await guest.getAttribute("aria-disabled")], ["Guest 192.168.30.0/24 Already added", "true"])
    await opened(page).locator("[data-value=br50]").click()
    assert.deepEqual(await bridges(dialog), ["br30", "br50"], "in the order they were added")
    assert.equal(await dialog.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Network 1")
    await part(networkRow(dialog, "br50"), "free").click()

    /* A row removed takes what it had with it, and the row in its place has the keys. */
    await withNetworks(dialog, "br0")
    await addAllow(page, dialog, "51-99", "br0")
    await removeRow(dialog, "br50").focus()
    await page.keyboard.press("Enter")
    await until(() => focused(networkPicker(dialog, "br0")), "the next row")
    await stands(dialog, ["Guest All clients", "Default .51–.99"], "nothing of it is left")
    await removeRow(dialog, "br0").click()
    await until(() => focused(networkPicker(dialog, "br30")), "and the one before after the last")
    assert.equal(await dialog.locator("[data-part=remove-network]").count(), 0)
    assert.equal(await dialog.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Guest")

    await addNetwork(dialog).click()
    await removeRow(dialog).click()
    assert.deepEqual(await bridges(dialog), ["br30"], "a blank one is let go too")
    await addNetwork(dialog).click()
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(JSON.parse(creates()[0].body).ingress, { kind: "smartDns", interfaces: ["br30"], allow: [] })
  }))

  test("with every free network in a row there is none to add", () => withPage(async (page) => {
    seedNetworks(daemon)
    daemon.setGateway({ interfaces: NETWORKS.slice(0, 3) })
    await page.reload()
    const dialog = await newOne(page)
    await pickNetwork(dialog, "br30")
    await addNetwork(dialog).click()
    await pickNetwork(dialog, "br0")
    assert.equal(await addNetwork(dialog).count(), 0, "IoT is someone's")
    await removeRow(dialog, "br30").click()
    assert.equal(await addNetwork(dialog).count(), 1)
  }))

  test("a row put on another network leaves nothing of the one before", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await addAllow(page, dialog, "51-99", "br0")
    await addAllow(page, dialog, "10.4.0.1", "br0")
    await stands(dialog, ["Default .51–.99", "10.4.0.1/32"], "a subnet behind it stands under the rows")
    await pickNetwork(dialog, "br30", "br0")
    await stands(dialog, ["Guest All clients"], "all of one no one shares")
    assert.equal(await dialog.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Guest")
    await pickNetwork(dialog, "br40", "br30")
    assert.deepEqual([await shares(dialog), await bridges(dialog), await words(allowBox(dialog, "br40"))], [[], ["br40"], "Add clients or range… Home"], "no one yet of one others share")
    await allowBox(dialog, "br40").click()
    await row(page, "rest").click()
    await closePicker(page)
    await stands(dialog, ["Home .0–.255 (excl. 4)"], "one press for the rest")
    await networkPicker(dialog, "br40").click()
    await opened(page).locator("[data-value=br40]").click()
    await stands(dialog, ["Home .0–.255 (excl. 4)"], "the same one again changes nothing")
  }))

  for (const touch of [false, true]) test(`the box's + stays where it is as the first chip lands and the last one goes, ${touch ? "touch" : "mouse"}`, () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await pickNetwork(dialog, "br30")
    await plusKeeps(networkRow(dialog, "br30").locator("[data-slot=network-box]"), {
      "a chip": () => addAllow(page, dialog, "60-80", "br30"),
      "the last one gone": () => button(dialog, "Remove 192.168.30.60–.80").click(),
    })
  }, { width: touch ? 360 : 1280, height: 900, touch }))

  for (const [engine, width, touch, locale] of [["chromium", 1280, false, "en-US"], ["chromium", 360, true, "ru-RU"], ["chromium", 320, true, "en-US"], ["webkit", 1280, false, "ru-RU"], ["webkit", 320, true, "ru-RU"]]) {
    test(`no edit under a bar moves it, its box or a row after it (${engine}, ${width}px, ${locale})`, () => withPage(async (page) => {
      seedNetworks(daemon)
      await page.locator("[data-slot=add-connection]").click()
      await page.locator("[data-add=smartDns]").click()
      const dialog = page.getByRole("dialog", { includeHidden: true })
      await networkRow(dialog).waitFor()
      await still(page)
      await withNetworks(dialog, "br30", "br0", "br40")
      /* Guest has a bar while a chip narrows it, so one of its chips stays. */
      await addAllow(page, dialog, "192.168.30.5", "br30")
      const scroll = () => dialog.evaluate((el) => { el.scrollTop = 0 })
      for (const [bridge, ...typed] of [["br30", "192.168.30.41", "60-80", "192.168.30.200"], ["br0", "192.168.1.71", "192.168.1.104", "80-99"]]) {
        await scroll()
        const before = await places(dialog)
        const same = async (what) => { await scroll(); assert.deepEqual(await places(dialog), before, `${bridge}: ${what}`) }
        for (const text of typed) {
          await addAllow(page, dialog, text, bridge)
          await same(`${text} added`)
        }
        for (let left = typed.length; left > 0; left--) {
          await networkRow(dialog, bridge).locator("[data-part=remove-match]").last().click()
          await same(`${left - 1} left`)
        }
        if (bridge === "br0") for (const whose of ["free", "mine"]) {
          await part(networkRow(dialog, bridge), whose).last().click()
          await same(`the bar's ${whose} part pressed`)
        }
        if (!touch) for (const at of [30, 90, 200]) {
          await page.mouse.move(...await placeOf(networkRow(dialog, bridge), at))
          await same(`.${at} pointed at`)
        }
      }
    }, { engine, width, height: 900, touch, locale }))
  }

  test("a gateway with one network has it whole, and what is typed there narrows it", () => withPage(async (page) => {
    seedNetworks(daemon, { without: ["office", "stream", "cams", "kids", "lab", "plcs"] })
    daemon.setGateway({ interfaces: [NETWORKS[0]] })
    await page.reload()
    const dialog = await newOne(page)
    const card = networkRow(dialog, "br0")
    await stands(dialog, ["Default All clients"], "the one network is offered")
    assert.deepEqual([await bar(card).count(), await addNetwork(dialog).count()], [0, 0])
    await allowBox(dialog).click()
    await search(page).fill("60-80")
    await opened(page).getByRole("option", { name: "Only 192.168.1.60–.80" }).waitFor()
    await search(page).press("Enter")
    await opened(page).getByRole("option", { name: /Apple TV/ }).click()
    await stands(dialog, ["Default .60–.80", "Default Apple TV .104"], "narrowed to them")
    assert.equal(await dialog.locator("[data-slot=scope-rest]").count(), 0)
    /* A subnet wider than the network is kept as it was written. */
    await pasteAllow(page, "192.168.0.0/16, 10.4.0.1")
    await stands(dialog, ["Default .60–.80", "Default Apple TV .104", "10.4.0.1/32", "192.168.0.0/16"], "never cut to the network")
    await closePicker(page)
    assert.equal(await legend(card).count(), 0, "no one else's colour to tell")
    await button(dialog, "Remove 10.4.0.1/32").focus()
    await page.keyboard.press("Enter")
    await until(() => focused(button(dialog, "Remove 192.168.0.0/16")), "the next one has the keys")
    await page.keyboard.press("Enter")
    await until(() => focused(networkPicker(dialog, "br0")), "and after the last the first row")
    assert.equal(await dialog.locator("[data-slot=scope-rest]").count(), 0, "the group goes with its last chip")
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(allowed(), [...allowOf("192.168.1.60", "192.168.1.80"), "192.168.1.104/32"].toSorted())
  }))

  test("what another connection came to take is marked in its own row, on the control that puts it right", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await withNetworks(dialog, "br30", "br50")
    await part(networkRow(dialog, "br50"), "free").click()
    const marked = () => dialog.locator("[aria-invalid=true]").evaluateAll((els) => els.map((el) => [el.closest("[data-bridge]").dataset.bridge, el.role ?? el.dataset.part]))
    arrives("br50", ["10.50.1.7/32"])
    await networkRow(dialog, "br50").getByText("Some clients already use another connection", { exact: true }).waitFor()
    assert.deepEqual(await marked(), [["br50", "matches"]], "some of the clients")
    arrives("br30", [])
    await networkRow(dialog, "br30").getByText("Late already routes Guest", { exact: true }).waitFor()
    assert.deepEqual(await marked(), [["br30", "combobox"]], "the network itself")
    await pressOver(button(dialog, "Create"), networkPicker(dialog, "br30"))
    await removeRow(dialog, "br30").click()
    assert.deepEqual(await marked(), [])
    await addNetwork(dialog).click()
    await networkPicker(dialog).click()
    assert.equal(await words(opened(page).locator("[data-value=br30]")), "Guest 192.168.30.0/24 Used by Late")
  }))

  test("a dozen networks scroll in their picker, with the buttons in sight", async () => {
    for (const size of [{ width: 1280, height: 900 }, { width: 360, height: 740, touch: true }, { width: 320, height: 740, touch: true }]) await withPage(async (page) => {
      seedNetworks(daemon)
      daemon.changeHost({ interfaces: [...NETWORKS, ...workshops(70, 80, 90, 100, 110, 120)] })
      const dialog = await newOne(page)
      await networkPicker(dialog).click()
      await row(page, "br120").waitFor()
      await still(page)
      const menu = await opened(page).boundingBox()
      assert.ok(menu.y >= 0 && menu.y + menu.height <= size.height && menu.height >= 240, JSON.stringify(menu))
      await row(page, "br120").click()
      await stands(dialog, ["Workshop 120 All clients"], "the last one is reached")
      const frame = await dialog.boundingBox()
      for (const at of [button(dialog, "Cancel"), button(dialog, "Create")]) {
        const box = await at.boundingBox()
        assert.ok(box.y >= frame.y && box.y + box.height <= frame.y + frame.height && frame.y >= 0 && frame.y + frame.height <= size.height, JSON.stringify([box, frame]))
      }
    }, size)
  })
})

describe("the bar", () => {
  test("a free part is claimed where it is pressed, an own one let go, and pointing says whose each is", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await withNetworks(dialog, "br0")
    const card = networkRow(dialog, "br0")
    assert.deepEqual(await drawn(card), [["free", 0, 10], ["taken", 10, 41], ["free", 51, 77], ["taken", 128, 128]])
    assert.equal(await words(bar(card)), ".0 .64 .128 .192 .255")
    assert.deepEqual(await all(legend(card)), ["Office .10–.50", "Streaming .128–.255"])
    assert.equal(await card.locator("[data-slot=map-legend] button").count(), 0)
    const inks = await part(card, "taken").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor))
    assert.equal(new Set(inks).size, 2, "each owner's own colour")

    const spot = await placeOf(card, 90)
    const keys = async () => (await legend(card).evaluateAll((els) => els.map((el) => { const { x, y } = el.getBoundingClientRect(); return [x, y] })))
    const [before, height] = [await keys(), (await card.boundingBox()).height]
    await page.mouse.move(...await placeOf(card, 30))
    assert.equal(await words(readout(card)), "Office · .10–.50 · 41 IPs")
    await page.mouse.move(...spot)
    assert.equal(await words(readout(card)), ".51–.127 · 77 IPs")
    await page.mouse.click(...spot)
    await stands(dialog, ["Default .51–.127"], "one press")
    assert.equal(await words(readout(card)), "Yours · .51–.127 · 77 IPs")
    assert.deepEqual((await drawn(card))[2], ["mine", 51, 77])
    assert.deepEqual(await all(legend(card)), ["Office .10–.50", "Streaming .128–.255"], "others' colours alone")
    assert.deepEqual([await keys(), (await card.boundingBox()).height], [before, height], "the keys stay where they were")
    await page.mouse.click(...spot)
    await stands(dialog, [], "and pressed again it is let go")

    /* One stop for the keys, and the arrows between the parts. */
    const nth = (n) => bar(card).locator("[data-span]").nth(n)
    assert.equal(await bar(card).locator("[tabindex='0']").count(), 1)
    await nth(0).focus()
    await page.keyboard.press("ArrowRight")
    assert.equal(await words(readout(card)), "Office · .10–.50 · 41 IPs")
    await page.keyboard.press("ArrowRight")
    assert.equal(await nth(2).getAttribute("aria-label"), "Add .51–.127 · 77 IPs")
    await page.keyboard.press("Enter")
    await stands(dialog, ["Default .51–.127"], "Enter claims it")
    assert.deepEqual([await nth(2).getAttribute("aria-label"), await focused(nth(2))], ["Remove Yours · .51–.127 · 77 IPs", true])
    await nth(0).click()
    await stands(dialog, ["Default .0–.9", "Default .51–.127"], "the last of it")
    await page.mouse.move(5, 5)
    await nth(0).blur()
    assert.equal(await words(readout(card)), "")

    for (const label of ["Remove 192.168.1.0–.9", "Remove 192.168.1.51–.127"]) await button(dialog, label).click()
    await allowBox(dialog, "br0").click()
    assert.equal(await wholeNetwork(page).count(), 0, "no All clients where others have a part")
    assert.equal(await words(row(page, "rest")), "Everyone else .0–.9, .51–.127")
    await row(page, "rest").click()
    assert.equal(await row(page, "rest").count(), 0)
    await closePicker(page)
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(allowed(), [...allowOf("192.168.1.0", "192.168.1.9"), ...allowOf("192.168.1.51", "192.168.1.127")].toSorted())
    assert.equal(await words(tile(page, "Default").locator("[data-slot=tile-networks]")), "Default .0–.9, .51–.127")
  }))

  test("a pressed part that joins its neighbour leaves the keys on the one they became", async () => {
    for (const engine of ENGINES) await withPage(async (page) => {
      seedNetworks(daemon)
      const dialog = await newOne(page)
      await addAllow(page, dialog, "60-80", "br0")
      const card = networkRow(dialog, "br0")
      await bar(card).getByRole("button", { name: "Add .81–.127 · 47 IPs", exact: true }).focus()
      await page.keyboard.press("Enter")
      await stands(dialog, ["Default .60–.127"], "one range")
      await until(() => focused(bar(card).getByRole("button", { name: "Remove Yours · .60–.127 · 68 IPs", exact: true })), `${engine}: the keys stay on the bar`)
    }, { engine })
  })

  test("single clients and a small range in a wide subnet are ticks, and a press beside them takes everyone else", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await withNetworks(dialog, "br40", "br60")
    const [home, plant] = [networkRow(dialog, "br40"), networkRow(dialog, "br60")]
    const small = async (card) => (await drawn(card)).filter(([, what]) => what === "tick")
    assert.deepEqual(await small(home), Array(4).fill(["taken", "tick", 3]))
    assert.deepEqual(await all(legend(home)), ["Kids 4 devices"])
    await part(home, "taken").first().hover()
    await until(async () => (await words(readout(home))) === "Kids · Switch · .14", "a client by its name")
    await part(home, "free").last().hover()
    assert.equal(await words(readout(home)), "Everyone else · 252 IPs")
    assert.equal(new Set(await part(home, "free").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor))).size, 1, "all it takes is lit")
    await part(home, "free").last().click()
    await stands(dialog, ["Home .0–.255 (excl. 4)"], "never as the whole subnet")
    assert.deepEqual(await small(home), Array(4).fill(["taken", "tick", 3]), "what is between them is drawn as wide as it is")
    assert.deepEqual(await small(plant), Array(4).fill(["taken", "tick", 3]), "a /24 in a /16 is seen too")
    assert.equal(await words(bar(plant)), ".0.0 .255.255")
    await allowBox(dialog, "br60").click()
    assert.equal(await words(row(page, "rest")), "Everyone else 65,277 IPs")
    await closePicker(page)
    await removeRow(dialog, "br60").click()
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.equal(await words(tile(page, "Home").locator("[data-slot=tile-networks]")), "Home .0–.255 (excl. 4)")
    const again = await settingsOf(page, "Home")
    await stands(again, ["Home .0–.255 (excl. 4)"], "as stored")
    assert.equal(await button(again, "Save").isDisabled(), true)
  }))

  test("a range is drawn on its own row's bar while it is typed, which the list never covers", () => withPage(async (page) => {
    seedNetworks(daemon)
    const [dialog, card] = await newOn(page, "br0")
    const preview = bar(card).locator("[data-slot=map-preview]")
    const at = () => preview.evaluate((el) => [parseFloat(el.style.left) * 2.56, parseFloat(el.style.width) * 2.56].map(Math.round))
    await search(page).fill("60-")
    await said(page, "First and last address, like 50-99")
    assert.equal(await preview.count(), 0)
    await search(page).fill("60-80")
    assert.deepEqual(await at(), [60, 21])
    assert.equal(await words(readout(card)), ".60–.80 · 21 IPs")
    assert.equal(await dialog.locator("[data-slot=map-preview]").count(), 1, "on no other bar")
    assert.deepEqual(await all(opened(page).getByRole("option")), ["Add 192.168.1.60–.80 21 IPs", "Kitchen speaker 192.168.1.71"], "the clients in it")
    await stands(dialog, [], "nothing is taken yet")
    await search(page).press("Enter")
    await stands(dialog, ["Default .60–.80"], "Enter adds it")
    assert.equal(await preview.count(), 0)
    assert.deepEqual((await drawn(card))[3], ["mine", 60, 21])
    await closePicker(page)
    for (const bridge of ["br0", "br40", "br60"]) {
      await withNetworks(dialog, bridge)
      await allowBox(dialog, bridge).click()
      await search(page).fill("5-60")
      await still(page)
      const [strip, menu] = [await bar(networkRow(dialog, bridge)).boundingBox(), await opened(page).boundingBox()]
      assert.ok(menu.y >= strip.y + strip.height || menu.y + menu.height <= strip.y, `${bridge}: ${JSON.stringify([strip, menu])}`)
      await closePicker(page)
    }
  }))
})

describe("what the rows hold", () => {
  test("a range and two devices, typed and ticked, come back in Settings as they were, with nothing to save", () => withPage(async (page) => {
    seedNetworks(daemon)
    const [dialog] = await newOn(page, "br0")
    const menu = opened(page)
    await menu.getByRole("group", { name: "Fixed IP" }).getByRole("option", { name: /Apple TV/ }).waitFor()
    assert.deepEqual(await all(menu.locator("[cmdk-group-heading]")), ["Fixed IP", "Dynamic IP · IP may change", "In Office", "In Streaming"], "what others have comes last")
    assert.equal(await menu.getByRole("group", { name: "In Streaming" }).getByRole("option", { name: /Kids iPad/ }).getAttribute("aria-disabled"), "true")
    await search(page).fill("51-99")
    await search(page).press("Enter")
    assert.equal(await menu.getByRole("option", { name: /Doorbell/ }).getAttribute("aria-checked"), "true", "a client in the range is in")
    for (const name of [/Apple TV/, /iPhone/]) await menu.getByRole("option", { name }).click()
    await closePicker(page)
    const mine = ["Default .51–.99", "Default Apple TV .104", "Default iPhone .112"]
    await stands(dialog, mine, "devices by name")
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(allowed(), [...allowOf("192.168.1.51", "192.168.1.99"), "192.168.1.104/32", "192.168.1.112/32"].toSorted())
    const networks = tile(page, "Default").locator("[data-slot=tile-networks]")
    assert.deepEqual([await words(networks), await cardWords(networks)], ["Default .51–.99 + 2 devices", "Default · br0\n192.168.1.51–.99, .104, .112"])

    const again = await settingsOf(page, "Default")
    await stands(again, mine, "as stored")
    assert.deepEqual([await bridges(again), await focused(networkPicker(again, "br0"))], [["br0"], true], "an Enter as it opens takes nothing out")
    const save = button(again, "Save")
    assert.equal(await save.isDisabled(), true, "nothing changed")
    await button(again, "Remove Apple TV · 192.168.1.104").click()
    assert.equal(await save.isEnabled(), true)
    /* One let go out of the middle of the range, and taken back. */
    await allowBox(again, "br0").click()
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
    const dialog = await newOne(page)
    await withNetworks(dialog, "br0")
    await bar(networkRow(dialog, "br0")).getByRole("button", { name: "Add .51–.127 · 77 IPs", exact: true }).click()
    await withNetworks(dialog, "br30")
    await stands(dialog, ["Default .51–.127", "Guest All clients"], "both")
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
    assert.deepEqual([await bridges(again), await bar(again).count()], [["br0", "br30"], 1], "a row each, and a bar for the part")
    await stands(again, ["Default .51–.127", "Guest All clients"], "as stored")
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

  test("Settings open on the connection's own networks alone, its own part is not taken, and a part another took meanwhile is refused", () => withPage(async (page) => {
    seedNetworks(daemon)
    const lab = await settingsOf(page, "Lab")
    assert.deepEqual([await bridges(lab), await focused(networkPicker(lab, "br50"))], [["br50"], true])
    await page.keyboard.press("Escape")
    await lab.waitFor({ state: "detached" })
    const dialog = await settingsOf(page, "Office")
    const card = networkRow(dialog, "br0")
    await stands(dialog, ["Default .10–.50"], "its own")
    assert.deepEqual(await all(legend(card)), ["Streaming .128–.255"])
    await bar(card).getByRole("button", { name: "Add .51–.127 · 77 IPs", exact: true }).click()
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
    const [dialog] = await newOn(page, "br0")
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
    await stands(dialog, ["Default .51–.60", "Default Kitchen speaker .71"], "Enter takes the client found")
    await input.fill("zzz")
    await said(page, "No match")
    await input.fill("")
    await pasteAllow(page, "192.168.1.64/29, 192.168.1.104 nonsense 192.168.1.20 192.168.0.0/16")
    await until(async () => (await input.inputValue()) === "nonsense, 192.168.1.20, 192.168.0.0/16", "what couldn't be added stays in the search")
    await stands(dialog, ["Default .51–.60", "Default .64–.71", "Default Apple TV .104"], "a client in a range is part of it")
  }))

  test("a list past its 64 entries is refused in the list and on the bar, and what fits is not", () => withPage(async (page) => {
    /* Every hole splits what is left, so Everyone else around these takes far more than 64 prefixes. */
    const scattered = Array.from({ length: 30 }, (_, i) => `192.168.30.${8 * i + 5}/32`)
    seedNetworks(daemon)
    seedNetworks(daemon, { more: [network(daemon, "many", "Many", ["br30"], scattered)] })
    const [dialog, card] = await newOn(page, "br30")
    const over = /^That needs \d+ entries, 64 at most\. Use fewer or rounder ranges\.$/
    const refusal = opened(page).getByText(over)
    assert.equal(await words(row(page, "rest")), "Everyone else 226 IPs")
    await row(page, "rest").click()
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
    await part(card, "free").first().click()
    await card.getByText(over).waitFor()
    await stands(dialog, ["Guest .240–.255"], "the bar says why too")
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(allowed(), ["192.168.30.240/28"])
  }))

  test("with no key for UniFi's clients it takes addresses, and names no one", () => withPage(async (page) => {
    seedNetworks(daemon, { unifiTrouble: "noKey" })
    const dialog = await newOne(page)
    await withNetworks(dialog, "br40")
    const card = networkRow(dialog, "br40")
    await part(card, "taken").first().hover()
    await until(async () => (await words(readout(card))) === "Kids · .14", "by its address")
    await allowBox(dialog, "br40").click()
    const input = opened(page).getByPlaceholder("IP or range like 60-80", { exact: true })
    await input.fill("100-103")
    await input.press("Enter")
    await stands(dialog, ["Home .100–.103"], "a range needs no names")
    assert.equal(requests("GET", "api/unifi/clients").length, 0)
  }))
})

describe("on a phone, in both languages", () => {
  /** What is wider than its place, on the page and in every box a dialog or a menu holds. */
  const spills = (page) => page.evaluate(() => {
    const doc = document.documentElement
    return [...document.querySelectorAll("[role=dialog], [data-slot=network-box], [data-chip] > span, [data-slot=popover-content], [data-slot=network-rows], [data-slot=network-row], [data-slot=network-row] [role=combobox], [data-slot=map-readout], [data-slot=map-legend], [data-slot=subnet-bar], [cmdk-list], [cmdk-item], [data-tile], [data-slot=tile-scope]")]
      .filter((el) => { const { left, right, width } = el.getBoundingClientRect(); return width > 0 && (el.scrollWidth > el.clientWidth + 1 || left < 0 || right > doc.clientWidth + 1) })
      .map((el) => `${el.dataset.slot ?? el.tagName}: ${el.innerText}`.replace(/\s+/g, " ")).concat(doc.scrollWidth > doc.clientWidth ? [`the page is ${doc.scrollWidth}px wide`] : [])
  })

  for (const locale of ["en-US", "ru-RU"]) test(`every row and its lists fit 320px and 360px in ${locale}`, () => withPage(async (page) => {
    const ru = locale === "ru-RU"
    seedNetworks(daemon)
    daemon.changeHost({ interfaces: [...NETWORKS, ...workshops(70, 80)] })
    const fits = async (what, ...wide) => {
      await still(page)
      for (const width of [...wide, 320, 360]) {
        await page.setViewportSize({ width, height: 800 })
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
        assert.deepEqual(await spills(page), [], `${what} at ${width}px`)
      }
    }
    await page.locator("[data-slot=add-connection]").tap()
    await page.locator("[data-add=smartDns]").tap()
    const dialog = page.getByRole("dialog", { includeHidden: true })
    await networkRow(dialog).waitFor()
    await fits("a blank row", 1280)
    assert.equal(await dialog.evaluate((el) => el.contains(document.activeElement) && document.activeElement.matches("input, button")), false, "no keyboard and no control has the keys as it opens")
    await networkPicker(dialog).tap()
    await fits("the networks", 1280)
    await row(page, "br0").tap()
    const free = await part(networkRow(dialog, "br0"), "free").nth(1).evaluate((el) => parseFloat(getComputedStyle(el, "::after").height))
    assert.ok(free >= 44, "a finger has 44px of a part")
    for (const bridge of ["br0", "br30", "br40", "br50", "br60", "br80"]) {
      await withNetworks(dialog, bridge)
      await allowBox(dialog, bridge).tap()
      await search(page).waitFor()
      if (bridge === "br0") {
        const placeholder = await search(page).evaluate((el) => { const c = document.createElement("canvas").getContext("2d"); c.font = getComputedStyle(el).font; return [c.measureText(el.placeholder).width, el.clientWidth - parseFloat(getComputedStyle(el).paddingLeft)] })
        assert.ok(placeholder[0] <= placeholder[1], `the search says all of what it takes: ${placeholder}`)
      }
      await fits(`${bridge}'s list`)
      await opened(page).locator("[data-value=whole], [data-value=rest]").tap()
      if (bridge === "br60") {
        await opened(page).getByText(ru ? /можно не больше 51/ : /51 at most/).waitFor()
        await fits("no room for the rest of Plant")
      }
      await search(page).fill("60-80")
      await fits(`${bridge}, typed`)
      await closePicker(page)
      if (bridge === "br60") await part(networkRow(dialog, bridge), "free").first().tap()
      await fits(`${bridge} after`, 1280)
    }
    const whole = ru ? "Все клиенты" : "All clients"
    await stands(dialog, ["Default .0–.9", "Default .51–.127", `Guest ${whole}`, ru ? "Home .0–.255 (кроме 4)" : "Home .0–.255 (excl. 4)", "Campus .0.0–.2.255", "Plant .0.0–.9.255", `Workshop 80 ${whole}`], "each on its row")
  }, { width: 360, height: 800, touch: true, locale }))

  for (const [width, height, touch] of [[1280, 760, false], [360, 740, true]]) test(`a list opens on the side of its box with room for it at ${width}×${height}, beside the bar`, () => withPage(async (page) => {
    seedNetworks(daemon)
    daemon.changeHost({ interfaces: [...NETWORKS, ...workshops(70)] })
    /* A dozen clients on each, so every list is longer than its room. */
    daemon.set({ unifiClients: ["192.168.1", "192.168.30", "10.60.1", "192.168.70"].flatMap((lan) => Array.from({ length: 12 }, (_, i) => ({ ip: `${lan}.${60 + i}`, name: `Sensor ${i + 1}`, fixedIP: true, online: true }))) })
    const dialog = await newOne(page)
    /* The sides a list is painted on from its first frame, so none shows it on the wrong one. */
    await page.evaluate(() => {
      window.sides = []
      const look = () => {
        const menu = document.querySelector("[data-slot=popover-content][data-state=open]")
        if (menu && menu.getBoundingClientRect().bottom > 0) window.sides.push(menu.dataset.side)
        requestAnimationFrame(look)
      }
      look()
    })
    const seen = {}
    await withNetworks(dialog, "br0", "br30", "br60", "br70")
    /* A bar over each, and room above the first. */
    for (const bridge of ["br30", "br70"]) await addAllow(page, dialog, "5-9", bridge)
    for (const bridge of ["br0", "br30", "br60", "br70"]) {
      const row = networkRow(dialog, bridge)
      /* The last row stands at the foot of the dialog, the first at its head. */
      await row.evaluate((el, block) => el.scrollIntoView({ block }), bridge === "br0" ? "start" : "end")
      await page.evaluate(() => { window.sides = [] })
      await allowBox(dialog, bridge).click()
      await opened(page).getByRole("option", { name: /Sensor 12/ }).waitFor()
      await still(page)
      const [menu, box, strip] = [await opened(page).boundingBox(), await row.locator("[data-slot=network-box]").boundingBox(), await bar(row).boundingBox()]
      const side = await opened(page).getAttribute("data-side")
      const say = `${bridge}: ${JSON.stringify({ side, menu, box, strip })}`
      assert.deepEqual([...new Set(await page.evaluate(() => window.sides))], [side], `${bridge}: on one side from the first frame`)
      assert.ok(menu.y >= 16 && menu.y + menu.height <= height - 15, say)
      assert.ok(menu.height >= 240, say)
      assert.ok(menu.y >= strip.y + strip.height || menu.y + menu.height <= strip.y, `${say}: the bar in sight`)
      seen[bridge] = side
      await closePicker(page)
    }
    assert.deepEqual([seen.br0, seen.br70], ["bottom", "top"])
  }, { width, height, touch }))

  test("a short screen keeps the list in reach", () => withPage(async (page) => {
    seedNetworks(daemon)
    await newOn(page, "br0")
    await still(page)
    const [popover, rows] = [await opened(page).boundingBox(), await opened(page).locator("[cmdk-list]").boundingBox()]
    assert.ok(rows.height >= 60 && rows.y + rows.height <= popover.y + popover.height + 1 && popover.y >= 0 && popover.y + popover.height <= 420, JSON.stringify([popover, rows]))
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
