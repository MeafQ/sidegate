// Who a Network connection takes: a row for each of its networks, with its picker and its box of chips, whose list has the network's bar at its head, and the same words on the tile.
import assert from "node:assert/strict"
import { addAllow, addNetwork, allowBox, bar, chips, closePicker, networkPicker, networkRow, part, pasteAllow, pickNetwork, pressPart, removeRow, shares, wholeNetwork, withNetworks } from "./allow-field.mjs"
import { allowOf, AMS, network, NETWORKS, seedNetworks } from "./network-seed.mjs"
import { cardWords, chooseConnection, creates, daemon, describe, ENGINES, engineTag, highlightOf, open, opened, plusKeeps, pressOver, requests, test, tile, underPointer, until } from "./page-harness.mjs"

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
const readout = (page) => page.locator("[data-slot=popover-content][data-state=open] [data-slot=map-readout]")
const legend = (page) => opened(page).locator("[data-slot=map-legend] > span")
const search = (page) => opened(page).locator("[cmdk-input]")
const said = (page, text) => opened(page).getByText(text, { exact: true }).waitFor()
const row = (page, value) => opened(page).locator(`[cmdk-item][data-value="${value}"]`)
const focused = (locator) => locator.evaluate((el) => el === document.activeElement)
/** A bar's parts as [whose, first address, how many], and a tick by its width in pixels. */
const drawn = (page) => bar(page).locator("[data-span]").evaluateAll((parts) => parts.map((el) => (el.dataset.tick ? [el.dataset.span, "tick", el.offsetWidth]
  : [el.dataset.span, Math.round(parseFloat(el.style.left) * 2.56), Math.round(parseFloat(el.style.width) * 2.56)])))
/** The middle of an address on a /24's bar, on the page. */
async function placeOf(page, last) {
  const { x, y, width, height } = await bar(page).boundingBox()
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
/** A new Network connection's dialog on `bridge`, its list of clients open. */
async function newOn(page, bridge) {
  const dialog = await newOne(page)
  await withNetworks(dialog, bridge)
  await allowBox(dialog, bridge).click()
  return dialog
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

/** Where each row, its picker and box stand, the button after them, and the open list, its bar, its search and what is `more`. */
const places = (page, more = "") => page.evaluate((more) => [...document.querySelectorAll(`[role=dialog]:has([data-slot=network-rows]), [data-slot=network-row], [data-slot=network-row] [role=combobox], [data-slot=network-box], [data-slot=network-add], [data-slot=popover-content], [data-slot=subnet-bar], [cmdk-input]${more}`)]
  .map((at) => { const { top, bottom } = at.getBoundingClientRect(); return `${at.closest("[data-bridge]")?.dataset.bridge ?? ""} ${at.dataset.slot ?? at.dataset.value} ${top} ${bottom}` }), more)
/** Each row's picker and box, [left, top, right, bottom], and the heads' left edges. */
const grid = (dialog) => dialog.evaluate((el) => {
  const box = (at) => { const { left, top, right, bottom } = at.getBoundingClientRect(); return [left, top, right, bottom] }
  return {
    heads: [...el.querySelectorAll("[data-slot=network-heads] > *")].filter((at) => at.checkVisibility()).map((at) => box(at)[0]),
    fields: [...el.querySelectorAll("input[maxlength], [data-slot=field] > [role=combobox]")].map(box),
    rows: [...el.querySelectorAll("[data-slot=network-row]")].map((row) => [row.querySelector("[role=combobox]"), row.querySelector("[data-slot=network-box], [data-slot=clients-empty]")].filter((at) => at && at.checkVisibility()).map(box)),
  }
})

describe("the networks' rows", () => {
  test("a new one starts with one blank row, whose picker says who has what of every network", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    assert.deepEqual([await all(rows(dialog)), await dialog.locator("[data-slot=network-box], [data-slot=subnet-bar], [data-slot=network-add], [data-part=remove-network]").count()], [["Select network… Select a network first"], 0])
    assert.equal(await dialog.locator("[data-slot=clients-empty]").isDisabled(), true)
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
    assert.deepEqual([await dialog.getByRole("alert").count(), await dialog.locator("[data-slot=subnet-bar]").count(), await words(networkRow(dialog, "br30"))], [0, 0, "Guest 192.168.30.0/24 All clients Guest"])
    assert.equal(await dialog.getByRole("textbox", { name: "Name", exact: true }).inputValue(), "Guest")
    assert.deepEqual([await removeRow(dialog, "br30").count(), await addNetwork(dialog).count()], [0, 1], "a lone row can't be removed")
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(JSON.parse(creates()[0].body).ingress, { kind: "smartDns", interfaces: ["br30"], allow: [] })
  }))

  test("an empty box is all clients of a network to itself, which chips narrow and the last one gone gives back", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br30")
    const menu = opened(page)
    const phone = menu.getByRole("option", { name: /Guest phone/ })
    await phone.waitFor()
    assert.deepEqual([await words(wholeNetwork(page)), await wholeNetwork(page).getAttribute("aria-current"), await phone.getAttribute("aria-checked")], ["All clients 192.168.30.0/24", "true", "false"])
    assert.equal(await menu.getByRole("option").first().getAttribute("data-value"), "whole")
    await still(page)
    const place = await phone.boundingBox()
    await phone.click()
    await stands(dialog, ["Guest Guest phone .41"], "a client narrows it")
    assert.deepEqual(await phone.boundingBox(), place, "and stays under the press")
    assert.deepEqual((await drawn(page)).map(([whose]) => whose), ["free", "mine", "free"], "on the bar too")
    await wholeNetwork(page).click()
    await stands(dialog, ["Guest All clients"], "one press back")
    await phone.click()
    await phone.click()
    await stands(dialog, ["Guest All clients"], "and so does the last client let go")
    await phone.click()
    await closePicker(page)
    await until(() => focused(allowBox(dialog, "br30")), "Escape gives the keys back to the box")
    assert.equal(await dialog.locator("[data-slot=subnet-bar]").count(), 0, "a chip brings no bar onto the form")

    /* Its last chip, by the × or on the bar, and a press beside it there give all of it back. */
    await button(dialog, "Remove Guest phone · 192.168.30.41").focus()
    await page.keyboard.press("Enter")
    await stands(dialog, ["Guest All clients"], "×")
    await until(() => focused(allowBox(dialog, "br30")), "the box has the keys")
    await allowBox(dialog, "br30").click()
    for (const how of ["mine", "free"]) {
      await search(page).fill("60-80")
      await search(page).press("Enter")
      await part(page, how).first().focus()
      await page.keyboard.press("Enter")
      await stands(dialog, ["Guest All clients"], how)
      assert.deepEqual([await part(page, "mine").count(), await bar(page).getByRole("button").count(), await words(readout(page))], [1, 0, "All clients · 256 IPs"], "all of it, with nothing to press")
      await until(() => focused(part(page, "mine")), `${how}: the keys stay on the bar`)
    }
  }))

  test("a network others share starts with no one, must be given someone, and stays as its last chip goes", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await pickNetwork(dialog, "br0")
    const box = allowBox(dialog, "br0")
    assert.equal(await words(box), "Select clients… Default")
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
      else if (how === "bar") await pressPart(page, dialog, "br0", "mine")
      else {
        await box.click()
        await opened(page).getByRole("option", { name: /Apple TV/ }).click()
        await closePicker(page)
      }
      assert.deepEqual([await words(box), await dialog.getByRole("alert").count()], ["Select clients… Default", 0], how)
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
    await pressPart(page, dialog, "br50", "free")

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
    assert.deepEqual([await shares(dialog), await bridges(dialog), await words(allowBox(dialog, "br40"))], [[], ["br40"], "Select clients… Home"], "no one yet of one others share")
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
    test(`no edit in an open list moves it, its bar, its search or a row (${engine}, ${width}px, ${locale})`, engineTag(engine), () => withPage(async (page) => {
      seedNetworks(daemon)
      await page.locator("[data-slot=add-connection]").click()
      await page.locator("[data-add=smartDns]").click()
      const dialog = page.getByRole("dialog", { includeHidden: true }).first()
      await networkRow(dialog).waitFor()
      await still(page)
      await withNetworks(dialog, "br30", "br0", "br40")
      await allowBox(dialog, "br0").click()
      await row(page, "192.168.1.112").waitFor()
      await still(page)
      const before = await places(page)
      const same = async (what) => assert.deepEqual(await places(page), before, what)
      /* More chips than a line holds. */
      const ticked = ["192.168.1.4", "192.168.1.52", "192.168.1.71", "192.168.1.104", "192.168.1.112"]
      for (const ip of ticked) {
        await row(page, ip).click()
        await same(`${ip} ticked`)
      }
      for (const ip of ticked) {
        await row(page, ip).click()
        await same(`${ip} let go`)
      }
      for (const whose of ["free", "mine"]) {
        await part(page, whose).last().click()
        await same(`the bar's ${whose} part pressed`)
      }
      if (!touch) for (const at of [30, 90, 200]) {
        await page.mouse.move(...await placeOf(page, at))
        await same(`.${at} pointed at`)
      }
      /* A search shortens the list, so one opened over its box has its head lower, but never its bar farther from its search. */
      const gap = () => opened(page).evaluate((el) => el.querySelector("[cmdk-input]").getBoundingClientRect().top - el.querySelector("[data-slot=subnet-bar]").getBoundingClientRect().top)
      const apart = await gap()
      for (const text of ["60-", "60-80"]) {
        await search(page).fill(text)
        assert.equal(await gap(), apart, `${text} typed`)
      }
    }, { engine, width, height: 900, touch, locale }))
  }

  for (const [width, touch, locale] of [[1280, false, "en-US"], [1280, true, "ru-RU"], [390, true, "en-US"], [320, true, "ru-RU"]]) {
    test(`a network and its clients are level, one line tall, on the form's columns (${width}px, ${touch ? "touch" : "mouse"}, ${locale})`, () => withPage(async (page) => {
      seedNetworks(daemon)
      await page.locator("[data-slot=add-connection]").click()
      await page.locator("[data-add=smartDns]").click()
      const dialog = page.getByRole("dialog", { includeHidden: true }).first()
      await networkRow(dialog).waitFor()
      const line = touch ? 46 : 32
      const check = async (what) => {
        await still(page)
        const { heads, fields: [name, exit], rows } = await grid(dialog)
        for (const [picker, box] of rows) {
          assert.equal(picker[3] - picker[1], line, `${what}: the picker's height`)
          if (!box) continue
          assert.equal(box[3] - box[1], line, `${what}: the box's height`)
          if (width === 1280) assert.deepEqual([box[1], picker[0], picker[2], box[0]], [picker[1], name[0], name[2], exit[0]], `${what}: level, under Name and Exit`)
          else assert.deepEqual([box[1], box[0], box[2]], [picker[3] + 6, name[0], name[2]], `${what}: under its picker`)
        }
        if (width === 1280) assert.deepEqual(heads, [name[0], exit[0]], `${what}: the heads over their columns`)
        else assert.deepEqual(heads, [], "one label")
        if (width === 1280 && rows.length === 1 && rows[0][1]) assert.equal(rows[0][1][2], exit[2], `${what}: as wide as Exit`)
      }
      await check("blank")
      await pickNetwork(dialog, "br30")
      await check("whole")
      await addAllow(page, dialog, "192.168.30.5", "br30")
      await check("one chip")
      await pickNetwork(dialog, "br0", "br30")
      await check("no one yet")
      await withNetworks(dialog, "br30")
      await addAllow(page, dialog, "51-99", "br0")
      await check("two rows")
      assert.equal(await dialog.locator("[data-slot=subnet-bar]").count(), 0, "no bar on the form")
    }, { width, height: 900, touch, locale }))
  }

  test("a gateway with one network has it whole, and what is typed there narrows it", () => withPage(async (page) => {
    seedNetworks(daemon, { without: ["office", "stream", "cams", "kids", "lab", "plcs"] })
    daemon.setGateway({ interfaces: [NETWORKS[0]] })
    await page.reload()
    const dialog = await newOne(page)
    await stands(dialog, ["Default All clients"], "the one network is offered")
    assert.equal(await addNetwork(dialog).count(), 0)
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
    assert.equal(await legend(page).count(), 0, "no one else's colour to tell")
    await closePicker(page)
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
    await pressPart(page, dialog, "br50", "free")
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
  test("a free part is claimed where it is pressed, an own one let go, and pointing says whose each is, with the list open throughout", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br0")
    await still(page)
    assert.deepEqual(await drawn(page), [["free", 0, 10], ["taken", 10, 41], ["free", 51, 77], ["taken", 128, 128]])
    assert.equal(await words(bar(page)), ".0 .64 .128 .192 .255")
    assert.match(await words(opened(page).locator("[data-slot=subnet-map]")), /^Default 192\.168\.1\.0\/24 87 unassigned Office /)
    assert.deepEqual(await all(legend(page)), ["Office .10–.50", "Streaming .128–.255"])
    assert.equal(await opened(page).locator("[data-slot=map-legend] button").count(), 0)
    const inks = await part(page, "taken").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor))
    assert.equal(new Set(inks).size, 2, "each owner's own colour")

    const spot = await placeOf(page, 90)
    const before = await places(page, ", [data-slot=map-legend] > span")
    const same = async () => assert.deepEqual(await places(page, ", [data-slot=map-legend] > span"), before, "nothing moves")
    await page.mouse.move(...await placeOf(page, 30))
    assert.equal(await words(readout(page)), "Office · .10–.50 · 41 IPs")
    await page.mouse.move(...spot)
    assert.equal(await words(readout(page)), ".51–.127 · 77 IPs")
    await page.mouse.click(...spot)
    await stands(dialog, ["Default .51–.127"], "one press")
    assert.equal(await words(readout(page)), "Yours · .51–.127 · 77 IPs")
    assert.deepEqual((await drawn(page))[2], ["mine", 51, 77])
    assert.deepEqual(await all(legend(page)), ["Office .10–.50", "Streaming .128–.255"], "others' colours alone")
    assert.equal(await row(page, "192.168.1.104").getAttribute("aria-checked"), "true", "and in the list")
    await same()
    await page.mouse.click(...spot)
    await stands(dialog, [], "and pressed again it is let go")
    await same()

    /* The list's keys go on from the bar: a step to its first row, a character to the search. */
    await page.keyboard.press("ArrowDown")
    assert.deepEqual([await focused(search(page)), (await highlightOf(opened(page))).drawn], [true, ["rest"]], "a step down is the first row")
    await part(page, "free").first().focus()
    await page.keyboard.type("6")
    assert.deepEqual([await focused(search(page)), await search(page).inputValue()], [true, "6"])
    await search(page).fill("")

    /* One stop for the keys, and the arrows between the parts. */
    const nth = (n) => bar(page).locator("[data-span]").nth(n)
    assert.equal(await bar(page).locator("[tabindex='0']").count(), 1)
    await nth(0).focus()
    await page.keyboard.press("ArrowRight")
    assert.equal(await words(readout(page)), "Office · .10–.50 · 41 IPs")
    await page.keyboard.press("ArrowRight")
    assert.equal(await nth(2).getAttribute("aria-label"), "Add .51–.127 · 77 IPs")
    await page.keyboard.press("Enter")
    await stands(dialog, ["Default .51–.127"], "Enter claims it")
    assert.deepEqual([await nth(2).getAttribute("aria-label"), await focused(nth(2))], ["Remove Yours · .51–.127 · 77 IPs", true])
    await nth(0).click()
    await stands(dialog, ["Default .0–.9", "Default .51–.127"], "the last of it")
    await page.mouse.move(5, 5)
    await nth(0).blur()
    assert.equal(await words(readout(page)), "")
    await closePicker(page)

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

  for (const engine of ENGINES) test(`a pressed part that joins its neighbour leaves the keys on the one they became (${engine})`, engineTag(engine), () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await addAllow(page, dialog, "60-80", "br0")
    await allowBox(dialog, "br0").click()
    await bar(page).getByRole("button", { name: "Add .81–.127 · 47 IPs", exact: true }).focus()
    await page.keyboard.press("Enter")
    await stands(dialog, ["Default .60–.127"], "one range")
    await until(() => focused(bar(page).getByRole("button", { name: "Remove Yours · .60–.127 · 68 IPs", exact: true })), "the keys stay on the bar")
  }, { engine }))

  test("single clients and a small range in a wide subnet are ticks, and a press beside them takes everyone else", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await withNetworks(dialog, "br60", "br40")
    const small = async () => (await drawn(page)).filter(([, what]) => what === "tick")
    await allowBox(dialog, "br60").click()
    assert.deepEqual(await small(), Array(4).fill(["taken", "tick", 3]), "a /24 in a /16 is seen too")
    assert.equal(await words(bar(page)), ".0.0 .255.255")
    assert.equal(await words(row(page, "rest")), "Everyone else 65,277 IPs")
    await closePicker(page)
    await removeRow(dialog, "br60").click()
    await allowBox(dialog, "br40").click()
    assert.deepEqual(await small(), Array(4).fill(["taken", "tick", 3]))
    assert.deepEqual(await all(legend(page)), ["Kids 4 devices"])
    await part(page, "taken").first().hover()
    await until(async () => (await words(readout(page))) === "Kids · Switch · .14", "a client by its name")
    await part(page, "free").last().hover()
    assert.equal(await words(readout(page)), "Everyone else · 252 IPs")
    assert.equal(new Set(await part(page, "free").evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor))).size, 1, "all it takes is lit")
    await part(page, "free").last().click()
    await stands(dialog, ["Home .0–.255 (excl. 4)"], "never as the whole subnet")
    assert.deepEqual(await small(), Array(4).fill(["taken", "tick", 3]), "what is between them is drawn as wide as it is")
    await closePicker(page)
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.equal(await words(tile(page, "Home").locator("[data-slot=tile-networks]")), "Home .0–.255 (excl. 4)")
    const again = await settingsOf(page, "Home")
    await stands(again, ["Home .0–.255 (excl. 4)"], "as stored")
    assert.equal(await button(again, "Save").isDisabled(), true)
  }))

  for (const [width, touch] of [[1280, false], [360, true]]) test(`a range is drawn on the bar over the search while it is typed, at ${width}px`, () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br0")
    const preview = bar(page).locator("[data-slot=map-preview]")
    const at = (size = 256) => preview.evaluate((el, size) => [parseFloat(el.style.left), parseFloat(el.style.width)].map((n) => Math.round((n * size) / 100)), size)
    await search(page).fill("60-")
    await said(page, "First and last address, like 50-99")
    assert.equal(await preview.count(), 0)
    await search(page).fill("60-80")
    assert.deepEqual(await at(), [60, 21])
    assert.equal(await words(readout(page)), ".60–.80 · 21 IPs")
    assert.deepEqual(await all(opened(page).getByRole("option")), ["Add 192.168.1.60–.80 21 IPs", "Kitchen speaker 192.168.1.71"], "the clients in it")
    await stands(dialog, [], "nothing is taken yet")
    await search(page).press("Enter")
    await stands(dialog, ["Default .60–.80"], "Enter adds it")
    assert.equal(await preview.count(), 0)
    assert.deepEqual((await drawn(page))[3], ["mine", 60, 21])
    await closePicker(page)
    await withNetworks(dialog, "br50")
    await allowBox(dialog, "br50").click()
    assert.equal(await words(bar(page)), ".0.0 .3.255")
    await search(page).fill("1.0-2.255")
    assert.deepEqual(await at(1024), [256, 512])
    assert.equal(await words(readout(page)), ".1.0–.2.255 · 512 IPs")
    await still(page)
    const [strip, field] = [await bar(page).boundingBox(), await search(page).boundingBox()]
    assert.ok(field.y > strip.y + strip.height && field.y - strip.y - strip.height < 24, JSON.stringify([strip, field]))
  }, { width, height: 780, touch }))
})

describe("a row on the bar", () => {
  test("the row under the mouse or reached by the keys is hatched on the bar and named over it, after a part pointed at and what is typed", () => withPage(async (page) => {
    seedNetworks(daemon)
    await newOn(page, "br0")
    await row(page, "192.168.1.104").waitFor()
    await still(page)
    /** Each hatched part as [first address, how many], a tick by its middle. */
    const hatched = () => bar(page).locator("[data-slot=map-preview]").evaluateAll((els) => els.map((el) => {
      const address = (px) => Math.round((px / el.offsetParent.clientWidth) * 256)
      return el.offsetWidth === 3 ? [address(el.offsetLeft + 1.5), "tick"] : [address(el.offsetLeft), address(el.offsetWidth)]
    }))
    const shows = async (read, spans, why) => {
      await until(async () => (await words(readout(page))) === read, why, 3000).catch(() => {})
      assert.equal(await words(readout(page)), read, why)
      assert.deepEqual(await hatched(), spans, why)
    }
    await shows("87 unassigned", [], "the row cmdk highlights by itself shows nothing")
    const before = await places(page)
    await row(page, "192.168.1.104").hover()
    await shows("Apple TV · .104", [[104, "tick"]], "a client")
    await row(page, "rest").hover()
    await shows("Everyone else · 87 IPs", [[0, 10], [51, 77]], "what is left")
    await row(page, "office:192.168.1.14").hover()
    await shows("MacBook Pro · .14", [[14, "tick"]], "another connection's client")
    await opened(page).locator('[cmdk-item][data-value^="office:"]').first().hover()
    await shows("Office · .10–.50 · 41 IPs", [[10, 41]], "another connection's range")
    assert.deepEqual(await places(page), before, "nothing moves")
    await page.mouse.move(...await placeOf(page, 200))
    await shows("Streaming · .128–.255 · 128 IPs", [], "a part of the bar")
    await page.mouse.move(5, 5)
    await shows("87 unassigned", [], "the mouse gone")

    await page.keyboard.press("Home")
    await shows("Everyone else · 87 IPs", [[0, 10], [51, 77]], "the keys")
    await page.keyboard.press("ArrowDown")
    await shows("Printer · .4", [[4, "tick"]], "a step down")
    await search(page).fill("60-80")
    await shows(".60–.80 · 21 IPs", [[60, 21]], "what is typed")
    await row(page, "192.168.1.71").hover()
    await shows(".60–.80 · 21 IPs", [[60, 21]], "over the row under the mouse")
    await page.mouse.move(...await placeOf(page, 200))
    await shows("Streaming · .128–.255 · 128 IPs", [], "a part of the bar over what is typed, whose hatch goes too")
    await page.mouse.move(5, 5)
    await shows(".60–.80 · 21 IPs", [[60, 21]], "and back")
    await page.mouse.move(5, 5)
    await search(page).fill("")
    await shows("87 unassigned", [], "the search cleared")
  }))

  test("a scroll under a still mouse puts the row that comes under it on the bar", () => withPage(async (page) => {
    seedNetworks(daemon)
    daemon.set({ unifiClients: Array.from({ length: 60 }, (_, i) => ({ ip: `192.168.30.${i + 10}`, name: `Client ${i + 10}`, fixedIP: true, online: true })) })
    await newOn(page, "br30")
    await row(page, "192.168.30.12").hover()
    await until(async () => (await words(readout(page))) === "Client 12 · .12", "the row's client")
    await page.keyboard.press("ArrowDown")
    await until(async () => (await words(readout(page))) !== "Client 12 · .12", "keyboard moved preview")
    const [mouse, list] = [await row(page, "192.168.30.12").boundingBox(), opened(page).locator("[cmdk-list]")]
    await page.mouse.wheel(0, 600)
    await until(() => list.evaluate((el) => el.scrollTop > 300), "scrolled")
    const under = await page.evaluate(([x, y]) => document.elementFromPoint(x, y).closest("[cmdk-item]").dataset.value.split(".").at(-1), [mouse.x + mouse.width / 2, mouse.y + mouse.height / 2])
    assert.notEqual(under, "12")
    await until(async () => (await words(readout(page))) === `Client ${under} · .${under}`, "the row now under it")
  }))

  test("all of a network to itself is hatched under the mouse on All clients", () => withPage(async (page) => {
    seedNetworks(daemon)
    await newOn(page, "br30")
    await wholeNetwork(page).hover()
    await until(async () => (await words(readout(page))) === "All clients · 256 IPs", "its readout")
    assert.equal(await bar(page).locator("[data-slot=map-preview]").count(), 1)
  }))
})

describe("what the rows hold", () => {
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

  test("part of one network and all of another are sent as clients and a network taken whole, which stays so while the gateway loses it", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOne(page)
    await withNetworks(dialog, "br0")
    await pressPart(page, dialog, "br0", "Add .51–.127 · 77 IPs")
    await withNetworks(dialog, "br30")
    await stands(dialog, ["Default .51–.127", "Guest All clients"], "both")
    await dialog.getByRole("combobox", { name: "Exit", exact: true }).click()
    await opened(page).locator('[data-value="server:l-ams"]').click()
    assert.equal(await words(dialog.locator("[id$='scope-ipv6']")), "IPv6 traffic on Default stays on UniFi.")
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Mixed")
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    const stored = allowOf("192.168.1.51", "192.168.1.127")
    const sent = ({ allow, whole }) => [allow, whole]
    assert.deepEqual(sent(JSON.parse(creates()[0].body).ingress), [stored, ["br30"]])
    const networks = tile(page, "Mixed").locator("[data-slot=tile-networks]")
    assert.deepEqual([await words(networks), await cardWords(networks)], ["Default .51–.127, Guest", "Default · br0\n192.168.1.51–.127\nGuest · br30\n192.168.30.1"])

    const again = await settingsOf(page, "Mixed")
    assert.deepEqual(await bridges(again), ["br0", "br30"], "a row each")
    await stands(again, ["Default .51–.127", "Guest All clients"], "as stored")
    const save = button(again, "Save")
    assert.equal(await save.isDisabled(), true)
    await addAllow(page, again, "192.168.1.5", "br0")
    daemon.changeHost({ interfaces: NETWORKS.filter((at) => at.name !== "br30") })
    await stands(again, ["Default .51–.127", "Default .5", "br30 · not found"], "one the gateway lost stays to be let go")
    await save.click()
    await again.waitFor({ state: "hidden" })
    const { ingress } = JSON.parse(requests("PUT", "api/slots/" + creates()[0].path.split("/").at(-1)).at(-1).body)
    assert.deepEqual([ingress.interfaces, ...sent(ingress)], [["br0", "br30"], [...stored, "192.168.1.5/32"].toSorted(), ["br30"]])
  }))

  test("a network taken whole beside a device of another keeps its name and its tile at ease through a new subnet and a second one", () => withPage(async (page) => {
    seedNetworks(daemon, { without: ["office", "stream", "cams"], more: [network(daemon, "family", "Family", ["br0", "br20"], ["192.168.20.8/32"], AMS, ["br0"])] })
    const at = tile(page, "Family")
    const networks = at.locator("[data-slot=tile-networks]")
    const others = NETWORKS.filter((net) => net.name !== "br0")
    const lan = (address, prefix) => ({ ...NETWORKS[0], address, prefix })
    const [moved, second] = [lan("10.77.0.1", "10.77.0.0/24"), lan("10.78.0.1", "10.78.0.0/24")]
    const calm = (await at.innerText()).replace(/\s+/g, " ")
    assert.match(calm, /Default, IoT 1 device/)
    for (const [interfaces, addresses] of [[[moved, ...others], ["10.77.0.1"]], [[moved, second, ...others], ["10.77.0.1", "10.78.0.1"]]]) {
      daemon.changeHost({ interfaces })
      await until(async () => (await cardWords(networks)).includes(addresses.at(-1)), "the card has the new address")
      const card = await cardWords(networks)
      for (const address of addresses) assert.ok(card.includes(address), card)
      assert.doesNotMatch(card, /192\.168\.1\./)
      assert.equal(await words(at), calm, "nothing on the tile changed")
      assert.equal(await at.locator(".text-warn, .text-bad, .text-destructive").count(), 0)
    }
    const dialog = await settingsOf(page, "Family")
    await stands(dialog, ["Default All clients", "IoT Hall camera .8"], "as stored")
    assert.equal(await button(dialog, "Save").isDisabled(), true)
  }))

  test("Settings open on the connection's own networks alone, its own part is not taken, and a part another took meanwhile is refused", () => withPage(async (page) => {
    seedNetworks(daemon)
    const lab = await settingsOf(page, "Lab")
    assert.deepEqual([await bridges(lab), await focused(networkPicker(lab, "br50"))], [["br50"], true])
    await page.keyboard.press("Escape")
    await lab.waitFor({ state: "detached" })
    const dialog = await settingsOf(page, "Office")
    await stands(dialog, ["Default .10–.50"], "its own")
    await allowBox(dialog, "br0").click()
    assert.deepEqual(await all(legend(page)), ["Streaming .128–.255"])
    await closePicker(page)
    await pressPart(page, dialog, "br0", "Add .51–.127 · 77 IPs")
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
    const dialog = await newOn(page, "br30")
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
    await stands(dialog, ["Guest .240–.255"], "a rounder one is taken")
    await part(page, "free").first().click()
    await refusal.waitFor()
    await stands(dialog, ["Guest .240–.255"], "a press on the bar says why too")
    await closePicker(page)
    await button(dialog, "Create").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(allowed(), ["192.168.30.240/28"])
  }))

  test("with no key for UniFi's clients it takes addresses, and names no one", () => withPage(async (page) => {
    seedNetworks(daemon, { unifiTrouble: "noKey" })
    const dialog = await newOne(page)
    await withNetworks(dialog, "br40")
    await allowBox(dialog, "br40").click()
    await part(page, "taken").first().hover()
    await until(async () => (await words(readout(page))) === "Kids · .14", "by its address")
    const input = opened(page).getByPlaceholder("IP or range like 60-80", { exact: true })
    await input.fill("100-103")
    await input.press("Enter")
    await stands(dialog, ["Home .100–.103"], "a range needs no names")
    assert.equal(requests("GET", "api/unifi/clients").length, 0)
  }))
})

describe("editing a range or an address in its chip", () => {
  const editOf = (dialog, name) => button(dialog, `Edit ${name}`)
  const menu = (page) => page.locator("[data-slot=popover-content][data-state=open]").filter({ has: page.locator("[data-slot=chip-editor]") })
  const editor = (page) => menu(page).locator("[data-slot=chip-editor]")
  const field = (page) => editor(page).locator("input")
  const gone = (page) => page.locator("[data-slot=popover-content]").waitFor({ state: "detached" })
  const den = (...allow) => seedNetworks(daemon, { more: [network(daemon, "den", "Den", ["br0"], allow)] })
  const RANGE = ["192.168.1.64/27", "192.168.1.104/32"]
  /** Each chip in the boxes: its words, whether it is dashed, and whether it opens an editor. */
  const looks = (dialog) => dialog.locator("[data-slot=network-box] [data-chip]").evaluateAll((els) => els.map((el) => [el.innerText.replace(/\s+/g, " ").trim(), el.matches("[data-manual]") && getComputedStyle(el).borderTopStyle === "dashed", el.querySelector("[data-part=edit-match]") !== null]))
  /** Where the bar draws `slot`: [first address, how many]. */
  const spanOn = (page, slot) => bar(page).locator(`[data-slot=${slot}]`).evaluateAll((els) => els.map((el) => [Math.round(parseFloat(el.style.left) * 2.56), Math.round(parseFloat(el.style.width) * 2.56)]))

  test("a range and an address with no name are dashed and edited; a named device is solid and only removed", () => withPage(async (page) => {
    den(...RANGE, "192.168.1.100/32")
    const dialog = await settingsOf(page, "Den")
    await stands(dialog, ["Default .64–.95", "Default .100", "Default Apple TV .104"], "as stored")
    assert.deepEqual(await looks(dialog), [[".64–.95", true, true], [".100", true, true], ["Apple TV .104", false, false]])
    await dialog.getByText("Apple TV", { exact: true }).click()
    assert.equal(await page.locator("[data-slot=popover-content]").count(), 0, "a press on a named device opens nothing")
    /* An address edited into a device's is that device, whose × has the keys. */
    await editOf(dialog, "192.168.1.100").click()
    await field(page).fill("192.168.1.52")
    await field(page).press("Enter")
    await gone(page)
    await stands(dialog, ["Default .64–.95", "Default Doorbell .52", "Default Apple TV .104"], "a named device")
    await until(() => focused(button(dialog, "Remove Doorbell · 192.168.1.52")), "the keys on its ×")
    assert.equal(await page.locator("[role=tooltip]").count(), 0)
  }))

  test("a name that comes to the address with the keys leaves them on its ×", () => withPage(async (page) => {
    seedNetworks(daemon, { more: [network(daemon, "den", "Den", ["br0"], ["192.168.1.64/27"])] })
    let answer
    const held = new Promise((done) => { answer = done })
    await page.route("**/api/unifi/clients", async (route) => { await held; await route.continue() })
    const dialog = await settingsOf(page, "Den")
    await editOf(dialog, "192.168.1.64–.95").click()
    await field(page).fill("192.168.1.71")
    await field(page).press("Enter")
    await gone(page)
    await until(() => focused(editOf(dialog, "192.168.1.71")), "still an address")
    answer()
    await stands(dialog, ["Default Kitchen speaker .71"], "named")
    await until(() => focused(button(dialog, "Remove Kitchen speaker · 192.168.1.71")), "the keys on its ×")
  }))

  test("a range opens on its short text under the bar, and Enter puts another in its place, against the draft without it", () => withPage(async (page) => {
    den(...RANGE)
    const dialog = await settingsOf(page, "Den")
    await stands(dialog, ["Default .64–.95", "Default Apple TV .104"], "as stored")
    await editOf(dialog, "192.168.1.64–.95").click()
    await still(page)
    assert.deepEqual([await field(page).inputValue(), await focused(field(page)), await field(page).evaluate((el) => el.selectionEnd - el.selectionStart)], ["64-95", true, 5], "its text, selected")
    assert.equal(await words(editor(page)), "Save")
    assert.deepEqual([await menu(page).locator("[cmdk-list], [cmdk-item], [cmdk-input]").count(), await menu(page).locator("input").count()], [0, 1], "no list of clients beside it")
    const [map, typed, box] = await Promise.all([menu(page).locator("[data-slot=subnet-map]"), editor(page).locator("[data-slot=input-group]"), editor(page)].map((at) => at.boundingBox()))
    assert.deepEqual([typed.y - map.y - map.height, box.y + box.height - typed.y - typed.height, typed.x - box.x].map(Math.round), [10, 10, 10], "the field as far from the bar as from the edges")
    assert.equal(await dialog.locator("[data-editing=true]").innerText(), ".64–.95")
    /* The bar has the chip's place dashed under what is typed, and is only read. */
    assert.deepEqual([await bar(page).getByRole("button").count(), await part(page, "mine").count()], [0, 1])
    assert.deepEqual([await spanOn(page, "map-edited"), await spanOn(page, "map-preview")], [[[64, 32]], [[64, 32]]])
    const { height } = await menu(page).boundingBox()
    for (const [text, at, read] of [
      ["45-70", [[45, 26]], ".45–.70 · 26 IPs"], ["51-115", [[51, 65]], ".51–.115 · 65 IPs"], ["51-", [], null], ["", [], null], ["10.4.0.0/24", [], null], ["45-70", [[45, 26]], ".45–.70 · 26 IPs"],
    ]) {
      await field(page).fill(text)
      assert.deepEqual([await spanOn(page, "map-edited"), await spanOn(page, "map-preview")], [[[64, 32]], at], text)
      if (read) assert.equal(await words(readout(page)), read)
      assert.equal((await menu(page).boundingBox()).height, height, `${text}: as tall as it was`)
    }
    await page.mouse.move(...await placeOf(page, 200))
    await until(async () => /Streaming/.test(await words(readout(page))), "the bar says whose a part is")
    assert.deepEqual(await spanOn(page, "map-preview"), [[45, 26]], "and what is typed stays drawn in the editor")
    await page.mouse.click(...await placeOf(page, 110))
    await stands(dialog, ["Default .64–.95", "Default Apple TV .104"], "a press on the bar takes nothing")
    await field(page).press("Enter")
    await gone(page)
    await stands(dialog, ["Default .51–.70", "Default Apple TV .104"], "replaced")
    await until(() => focused(editOf(dialog, "192.168.1.51–.70")), "the keys on what took its place")
    assert.equal(await page.locator("[role=tooltip]").count(), 0)
    await button(dialog, "Save").click()
    await dialog.waitFor({ state: "hidden" })
    assert.deepEqual(JSON.parse(requests("PUT", "api/slots/den")[0].body).ingress.allow, [...allowOf("192.168.1.51", "192.168.1.70"), "192.168.1.104/32"].toSorted())
  }))

  test("the last chip of a network to itself is replaced, never widened to all of it on the way", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br30")
    await search(page).fill("60-80")
    await search(page).press("Enter")
    await closePicker(page)
    await editOf(dialog, "192.168.30.60–.80").click()
    await still(page)
    assert.deepEqual((await drawn(page)).map(([whose]) => whose), ["free"], "the bar is without it, and not whole")
    await field(page).fill("60-70")
    assert.equal(await words(readout(page)), ".60–.70 · 11 IPs")
    await button(menu(page), "Save").click()
    await gone(page)
    await stands(dialog, ["Guest .60–.70"], "narrower")
    /* An address, then a range from it. */
    await editOf(dialog, "192.168.30.60–.70").press("Enter")
    await field(page).fill("192.168.30.42")
    await field(page).press("Enter")
    await gone(page)
    await stands(dialog, ["Guest .42"], "an address takes its place")
    await until(() => focused(editOf(dialog, "192.168.30.42")), "the keys on the address")
    await page.keyboard.press("Enter")
    assert.equal(await field(page).inputValue(), "192.168.30.42")
    await field(page).press("ArrowRight")
    await field(page).pressSequentially("-50")
    await field(page).press("Enter")
    await gone(page)
    await stands(dialog, ["Guest .42–.50"], "and grows into a range")
  }))

  test("the same text, a press outside and Escape change nothing; nothing typed, words and a taken range are refused in place", () => withPage(async (page) => {
    den(...RANGE)
    const dialog = await settingsOf(page, "Den")
    const chip = editOf(dialog, "192.168.1.64–.95")
    const before = ["Default .64–.95", "Default Apple TV .104"]
    for (const [what, act] of Object.entries({
      "the same text": () => page.keyboard.press("Enter"),
      "the same range in full": async () => { await field(page).fill("192.168.1.64/27"); await page.keyboard.press("Enter") },
      "a press outside": async () => { await field(page).fill("60-70"); const { x, y } = await page.locator("[data-slot=dialog-title]").boundingBox(); await page.mouse.click(x + 4, y + 4) },
      Escape: async () => { await field(page).fill("60-70"); await page.keyboard.press("Escape") },
    })) {
      await chip.press("Enter")
      await field(page).waitFor()
      await act()
      await gone(page)
      await until(() => focused(chip), `${what}: the keys back`)
      await stands(dialog, before, what)
      assert.equal(await button(dialog, "Save").isDisabled(), true, `${what}: nothing to save`)
    }
    await chip.click()
    for (const [text, why] of [
      ["fridge", "Enter a valid IPv4 address or CIDR"], ["50-", "First and last address, like 50-99"], ["10-20", "192.168.1.10–.20 is already in Office (192.168.1.10–.50)"],
      ["192.168.1.104", "Already added"], ["192.168.20.9", "192.168.20.9 is on IoT"], ["192.168.0.0/23", "Office and Streaming already has part of 192.168.0.0/23"],
    ]) {
      await field(page).fill(text)
      await field(page).press("Enter")
      assert.deepEqual([await words(editor(page).getByRole("alert")), await field(page).inputValue(), await field(page).getAttribute("aria-invalid")], [why, text, "true"])
    }
    await field(page).fill("")
    await field(page).press("Enter")
    assert.deepEqual([await editor(page).getByRole("alert").count(), await button(menu(page), "Save").isDisabled()], [0, true], "nothing typed is no entry")
    await stands(dialog, before, "every one refused")
    await page.keyboard.press("Escape")
    await gone(page)
    /* The + opens the plain list again. */
    await allowBox(dialog, "br0").click()
    await row(page, "rest").waitFor()
    assert.deepEqual([await editor(page).count(), await search(page).inputValue(), await dialog.locator("[data-editing=true]").count()], [0, "", 0])
  }))

  test("an edit past the 64 entries is refused in the editor", () => withPage(async (page) => {
    den(...Array.from({ length: 60 }, (_, i) => `10.9.${i}.0/24`), "192.168.1.64/27")
    const dialog = await settingsOf(page, "Den")
    await editOf(dialog, "192.168.1.64–.95").click()
    await field(page).fill("53-126")
    await field(page).press("Enter")
    assert.match(await words(editor(page).getByRole("alert")), /^That needs \d+ entries, 64 at most/)
    await field(page).fill("96-127")
    await field(page).press("Enter")
    await gone(page)
    await editOf(dialog, "192.168.1.96–.127").waitFor()
  }))

  test("a range with others' clients in it opens on its outer ends; one behind the network stands under the rows, removable alone", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br40")
    await row(page, "rest").click()
    await closePicker(page)
    await stands(dialog, ["Home .0–.255 (excl. 4)"], "the rest")
    await editOf(dialog, "192.168.40.0–.255 (excl. 4)").click()
    assert.equal(await field(page).inputValue(), "0-255")
    await field(page).fill("0-100")
    await field(page).press("Enter")
    await gone(page)
    await stands(dialog, ["Home .0–.100 (excl. 4)"], "cut short")
    await editOf(dialog, "192.168.40.0–.100 (excl. 4)").click()
    await field(page).fill("10.4.0.0/24")
    await field(page).press("Enter")
    await gone(page)
    await stands(dialog, ["10.4.0.0/24"], "a subnet behind it")
    assert.equal(await dialog.locator("[data-slot=scope-rest] :is([data-part=edit-match], [data-manual])").count(), 0)
    await until(() => focused(allowBox(dialog, "br40")), "with no chip left in the box, its button has the keys")
  }))

  for (const [width, locale] of [[320, "en-US"], [360, "en-US"], [320, "ru-RU"], [360, "ru-RU"]]) test(`fits and takes the keys under a finger at ${width}px in ${locale}`, () => withPage(async (page) => {
    den(...RANGE)
    await page.getByRole("group", { name: "Den", exact: true }).locator("[data-slot=smartdns-settings]").tap()
    const dialog = page.getByRole("dialog", { includeHidden: true }).first()
    const chip = dialog.locator("[data-part=edit-match]").first()
    await chip.waitFor()
    await still(page)
    assert.deepEqual([(await chip.locator("xpath=..").boundingBox()).height, (await chip.boundingBox()).height], [36, 34])
    await chip.tap()
    await field(page).waitFor()
    assert.equal(await focused(field(page)), true, "ready to type into")
    const fits = async (what) => {
      await still(page)
      const spills = await menu(page).evaluate((menu) => [menu, ...menu.querySelectorAll("[data-slot=chip-editor], [data-slot=chip-editor] > *, [data-slot=chip-editor] [data-size=default], [data-slot=subnet-map], [data-slot=map-readout]")]
        .filter((el) => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().left < 0 || el.getBoundingClientRect().right > innerWidth + 1).map((el) => el.textContent))
      assert.deepEqual(spills, [], what)
    }
    for (const text of ["10-20", "192.168.0.0/23"]) {
      await field(page).fill(text)
      await field(page).press("Enter")
      await editor(page).getByRole("alert").waitFor()
      await fits(text)
    }
    await field(page).fill("50-")
    await fits("half a range")
    await field(page).fill("45-70")
    await fits("a range")
    await editor(page).locator("[data-size=default]").tap()
    await gone(page)
    await until(async () => (await all(dialog.locator("[data-slot=network-box] [data-chip]")))[0] === ".51–.70", "replaced")
    await until(() => focused(chip), "the keys on it")
  }, { width, height: 800, locale, touch: true }))
})

describe("on a phone, in both languages", () => {
  /** What is wider than its place, on the page and in every box a dialog or a menu holds. */
  const spills = (page) => page.evaluate(() => {
    const doc = document.documentElement
    return [...document.querySelectorAll("[role=dialog], [data-slot=network-box], [data-slot=clients-empty], [data-chip] > span, [data-part=edit-match] > span, [data-slot=popover-content], [data-slot=network-rows], [data-slot=network-row], [data-slot=network-row] [role=combobox], [data-slot=map-readout], [data-slot=map-legend], [data-slot=subnet-bar], [cmdk-list], [cmdk-item], [data-tile], [data-slot=tile-scope]")]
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
    for (const bridge of ["br0", "br30", "br40", "br50", "br60", "br80"]) {
      await withNetworks(dialog, bridge)
      await allowBox(dialog, bridge).tap()
      await search(page).waitFor()
      if (bridge === "br0") {
        const free = await part(page, "free").nth(1).evaluate((el) => parseFloat(getComputedStyle(el, "::after").height))
        assert.ok(free >= 44, "a finger has 44px of a part")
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
      if (bridge === "br30") await page.keyboard.press("Enter")
      await closePicker(page)
      if (bridge === "br60") await pressPart(page, dialog, bridge, "free")
      await fits(`${bridge} after`, 1280)
    }
    const whole = ru ? "Все клиенты" : "All clients"
    await stands(dialog, ["Default .0–.9", "Default .51–.127", "Guest .60–.80", ru ? "Home .0–.255 (кроме 4)" : "Home .0–.255 (excl. 4)", "Campus .0.0–.2.255", "Plant .0.0–.9.255", `Workshop 80 ${whole}`], "each on its row")
  }, { width: 360, height: 800, touch: true, locale }))

  for (const [width, height, touch, last] of [[1280, 760, false, "bottom"], [360, 740, true, "top"]]) test(`a list opens on the side of its box with room for it at ${width}×${height}, its bar in sight`, () => withPage(async (page) => {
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
    for (const bridge of ["br0", "br30", "br60", "br70"]) {
      const row = networkRow(dialog, bridge)
      /* The last row stands at the foot of the dialog, the first at its head. */
      await row.evaluate((el, block) => el.scrollIntoView({ block }), bridge === "br0" ? "start" : "end")
      await page.evaluate(() => { window.sides = [] })
      await allowBox(dialog, bridge).click()
      await opened(page).getByRole("option", { name: /Sensor 12/ }).waitFor()
      await still(page)
      const [menu, box, strip] = [await opened(page).boundingBox(), await row.locator("[data-slot=network-box]").boundingBox(), await bar(page).boundingBox()]
      const side = await opened(page).getAttribute("data-side")
      const say = `${bridge}: ${JSON.stringify({ side, menu, box, strip })}`
      assert.deepEqual([...new Set(await page.evaluate(() => window.sides))], [side], `${bridge}: on one side from the first frame`)
      assert.ok(menu.y >= 16 && menu.y + menu.height <= height - 15, say)
      assert.ok(menu.height >= 240, say)
      assert.ok(menu.y >= box.y + box.height || menu.y + menu.height <= box.y, `${say}: beside the box`)
      assert.ok(strip.y >= menu.y && strip.y + strip.height < menu.y + menu.height, `${say}: the bar in sight`)
      seen[bridge] = side
      await closePicker(page)
    }
    assert.deepEqual([seen.br0, seen.br70], ["bottom", last])
  }, { width, height, touch }))

  test("hovering a filled bar or a single-device tick moves nothing, and another's tick keeps its colour", () => withPage(async (page) => {
    seedNetworks(daemon)
    const dialog = await newOn(page, "br0")
    await row(page, "rest").click()
    await still(page)
    /* With no unassigned address left, the readout starts empty and fills on hover without moving the bar or search. */
    const snapshot = async () => ({
      bar: await bar(page).boundingBox(),
      search: await search(page).boundingBox(),
    })
    assert.equal(await words(readout(page)), "")
    const rest = await snapshot()
    await page.mouse.move(...await placeOf(page, 60))
    assert.match(await words(readout(page)), /^Yours · \.51–\.127/)
    assert.deepEqual(await snapshot(), rest, "hovering a segment moves neither the bar nor the search")
    await page.mouse.move(0, 0)
    assert.equal(await words(readout(page)), "")
    assert.deepEqual(await snapshot(), rest, "leaving returns with zero shift")
    await closePicker(page)

    /* A single-device tick keeps the exact same height and vertical position on hover (no scale flicker). */
    await withNetworks(dialog, "br40")
    await allowBox(dialog, "br40").click()
    await still(page)
    const tick = bar(page).locator("[data-tick]").first()
    const before = await tick.boundingBox()
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
    assert.match(await words(readout(page)), /^Kids · /)
    assert.deepEqual(await tick.boundingBox(), before, "hovering a tick never resizes it")
    const { rest: drawn, hovered } = await underPointer(page, tick)
    assert.equal(hovered, drawn, "another connection's tick takes no press, so it doesn't light up")
  }))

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
      network(daemon, "mixed", "Mixed", ["br0", "br30"], allowOf("192.168.1.51", "192.168.1.99"), AMS, ["br30"]), network(daemon, "some", "Some", ["br0"], [...allowOf("192.168.1.0", "192.168.1.9"), "192.168.1.104/32", "192.168.1.112/32"]),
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
