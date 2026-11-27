// The page end to end against the fake daemon: a pin on a group's or a source's server, the band atop its menu, a row's one press
// that pins it, Set to and Return to auto.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { server } from "./fake-daemon.mjs"
import { servePage, auroraWithDown, board, daemon, dot, open, requests, tile, until } from "./page-harness.mjs"
import {
  anyPress, AURORA, band, busy, chosenHold, holdOf, line, menu, owners, painted, pinFor, pinIt, pressedFor, presses, row, says, setTo, switching,
} from "./switch-harness.mjs"

servePage()

describe("a pin on a group's or a source's server", () => {
  /** The owner's pin of `server`, ending `hours` from `at`, as the daemon holds it; the view names it while a slot is on it. */
  const prefer = (kind, id, server, hours = 24, at = Date.now()) => {
    const store = kind === "group" ? daemon.groups().find((g) => g.id === id) : daemon.source(id)
    daemon.changeOwner(kind, id, { preferred: server && { server, endsAt: new Date(at + hours * 3600e3).toISOString() }, ...(kind === "group" && { order: store.order }) })
  }
  /** Which boxes show a held pin, of every box with a pin on the board. */
  const pinned = async (page) => {
    const held = []
    for (const slot of ["EU", "Home", "Lab"]) if ((await line(page, slot).getAttribute("aria-pressed")) === "true") held.push(slot)
    return held
  }
  const head = (page) => menu(page).locator("[cmdk-group-heading]")
  const search = (page) => menu(page).locator("[cmdk-input]")
  const returnToAuto = (page) => band(page).getByRole("button", { name: "Return to auto", exact: true })
  /** The rows whose highlight is drawn: cmdk's highlighted row, on a ground of its own. */
  const drawnHighlight = (page) => menu(page).locator("[cmdk-item][data-selected=true]").evaluateAll((rows) => rows.filter((r) => getComputedStyle(r).backgroundColor !== "rgba(0, 0, 0, 0)").length)
  const focused = (locator) => locator.evaluate((el) => el === document.activeElement)
  const unpicks = () => daemon.log().filter((r) => r.method === "DELETE" && r.path.includes("/preferred/"))
  /** Playwright sends every down of a key already down as a repeat. */
  const held = async (page, ms) => { for (const stop = Date.now() + ms; Date.now() < stop;) { await page.keyboard.down("Enter"); await page.waitForTimeout(30) } }
  const closeMenu = async (page) => {
    await page.keyboard.press("Escape")
    await menu(page).waitFor({ state: "detached" })
  }

  test("17. the pin is a 28px icon button, 40px on a phone", async () => {
    owners()
    for (const [width, side] of [[1440, 28], [360, 40]]) {
      const { page, close } = await open("", { width })
      try {
        await line(page, "EU").waitFor()
        assert.deepEqual(await line(page, "EU").evaluate((el) => { const r = el.getBoundingClientRect(); return [r.width, r.height] }), [side, side], `${width} px`)
      } finally {
        await close()
      }
    }
  })

  test("17. at 360 px a pinned row's tag stands under its name, which no word of breaks, and Auto's band has the typical ping alone, its name whole", async () => {
    owners()
    daemon.set({ catalogue: daemon.catalogue().map((s) => (s.id === "l-ams" ? { ...s, label: "Netherlands · proxy", name: null } : s)) })
    const { page, close } = await open("", { width: 360, touch: true })
    try {
      await line(page, "EU").tap()
      await pinIt(page).waitFor()
      const cut = band(page).locator(".truncate").first()
      assert.equal(await cut.evaluate((el) => el.scrollWidth <= el.clientWidth), true, "the band's server name is whole")
      assert.match(await band(page).innerText(), /^Auto\s*·\s*Netherlands · proxy\s*\d+ ms\s*Pin 24h$/, "the typical ping alone")
      const hint = menu(page).locator("[data-slot=menu-footer]").getByText("Pick a server · pins for 24h", { exact: true })
      assert.equal(await hint.evaluate((el) => { const [r, f] = [el.getBoundingClientRect(), el.closest("[data-slot=menu-footer]").getBoundingClientRect()]; return el.scrollWidth <= el.clientWidth && r.height < 2 * parseFloat(getComputedStyle(el).lineHeight) && r.right <= f.right + 0.5 && r.left >= f.left - 0.5 }), true, "the footer's hint is whole, on one line")
      await closeMenu(page)
      prefer("group", AURORA, "l-ams")
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      await line(page, "EU").tap()
      await returnToAuto(page).waitFor()
      const name = row(page, "Netherlands").locator("[data-slot=option-name]")
      assert.equal(await name.evaluate((el) => {
        const words = document.createRange()
        words.setStart(el.firstChild, 0)
        words.setEnd(el.firstChild, "Netherlands".length)
        return words.getClientRects().length
      }), 1, "Netherlands on one line")
      const [tag, line1] = await Promise.all([row(page, "Netherlands").locator("[data-slot=pinned-tag]").boundingBox(), name.boundingBox()])
      assert.ok(tag.y >= line1.y + line1.height - 1, "the tag under the name")
    } finally {
      await close()
    }
  })

  test("17. at 360 × 800 a pinned band has its pin, the server's whole name and 4h left on one line, Set to and Return to auto on a line of their own, and the menu inside the screen", async () => {
    owners()
    daemon.set({ catalogue: daemon.catalogue().map((s) => (s.id === "l-ams" ? { ...s, label: "Netherlands · proxy", name: null } : s)) })
    prefer("group", AURORA, "l-ams", 4)
    const { page, close } = await open("", { width: 360, height: 800, touch: true })
    try {
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      await line(page, "EU").tap()
      await returnToAuto(page).waitFor()
      await holdOf(page, "24h").tap()
      await setTo(page, "24h").waitFor()
      /* A transition the tap cut short ends as cancelled. */
      await menu(page).evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      const cut = band(page).locator(".truncate").first()
      assert.equal(await cut.innerText(), "Netherlands · proxy")
      assert.equal(await cut.evaluate((el) => el.scrollWidth <= el.clientWidth), true, "the band's server name is whole")
      const box = (l) => l.evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } })
      const [name, left, set, back, frame] = await Promise.all([cut, band(page).getByText("4h left", { exact: true }), setTo(page, "24h"), returnToAuto(page), menu(page).locator("[data-slot=popover-content]")].map(box))
      assert.ok(Math.abs(left.top - name.top) < 4, "4h left on the name's line")
      assert.ok(set.top >= name.bottom && back.top >= name.bottom, "Set to and Return to auto under it")
      assert.ok(Math.abs(set.top - back.top) < 1 && back.left - set.right >= 8, `Set to and Return to auto side by side, ${back.left - set.right}px apart`)
      assert.ok(frame.top >= 0 && frame.bottom <= 800, `the menu stands inside the screen, ${JSON.stringify(frame)}`)
    } finally {
      await close()
    }
  })

  test("17. Pin for is a radio group: an arrow chooses the length it reaches, and the band's Pin says it", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await pinIt(page).waitFor()
      await holdOf(page, "24h").focus()
      await page.keyboard.press("ArrowLeft")
      await until(async () => (await chosenHold(page)) === "4h", "ArrowLeft chooses 4h")
      assert.equal(await holdOf(page, "4h").evaluate((el) => el === document.activeElement), true, "and takes the keys there")
      await page.keyboard.press("ArrowLeft")
      await until(async () => (await chosenHold(page)) === "1h", "ArrowLeft again chooses 1h")
      await pinIt(page, "1h").waitFor()
      await page.keyboard.press("ArrowRight")
      await until(async () => (await chosenHold(page)) === "4h", "ArrowRight chooses 4h")
      await page.keyboard.press("Shift+Tab")
      await pinIt(page, "4h").waitFor()
      assert.equal(await chosenHold(page), "4h", "leaving keeps the length the arrows chose")
      /* Pressed back to back, with no wait between: each lands on the length the last one reached. */
      await holdOf(page, "1h").focus()
      await page.keyboard.press("ArrowRight")
      await page.keyboard.press("ArrowRight")
      assert.equal(await chosenHold(page), "24h", "two arrows, two lengths on")
      assert.equal(await holdOf(page, "24h").evaluate((el) => el === document.activeElement), true)
      await page.keyboard.press("ArrowRight")
      assert.equal(await chosenHold(page), "1h", "from 24h ArrowRight goes round to 1h")
    } finally {
      await close()
    }
  })

  test("17. a held pin fills the pin on every box of its owner, heard as Pinned with when it ends, and on no other box", async () => {
    owners()
    const lab = daemon.slot("lab")
    daemon.set({ slots: new Map(daemon.slots().map((x) => [x.id, x.id === "lab" ? { ...lab, server: "l-ams", appliedServer: "l-ams", runtime: { ...lab.runtime, applied: { kind: "up", server: "l-ams" } } } : x])) })
    const { page, close } = await open("")
    try {
      await line(page, "EU").waitFor()
      assert.deepEqual(await pinned(page), [], "no pin, none held")
      assert.equal(await line(page, "EU").getAttribute("aria-label"), "Pin server")
      assert.doesNotMatch(await board(page).innerText(), /Manual|Pinned|for now/, "nothing on the board speaks of a pin before one")
      prefer("group", AURORA, "l-ams")
      await until(async () => (await pinned(page)).length === 2, "the group's boxes to show the pin")
      assert.deepEqual(await pinned(page), ["EU", "Home"], "the group's boxes, not Lab, on the same server by its source")
      assert.equal(await line(page, "EU").getAttribute("aria-label"), "Pinned, ends in 1 day")
      assert.equal(await line(page, "EU").locator("svg.lucide-pin.fill-current").count(), 1, "the pin filled")
      assert.equal(await line(page, "Lab").getAttribute("aria-label"), "Pin server", "Lab's own owner holds no pin")
      prefer("group", AURORA, null)
      prefer("source", "aurora", "l-ams")
      await until(async () => (await pinned(page)).join() === "Lab", "a source's pin on its own box alone")
    } finally {
      await close()
    }
  })

  test("17. the band on Auto names the server the routes are on, its ping and Pin 24h, which pins it there, and the menu opens with the keys in its search", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await head(page).waitFor()
      assert.equal(await band(page).getAttribute("data-band"), "auto")
      assert.match(await band(page).innerText(), /^Auto\s*·\s*Amsterdam\s*15 \/ 21 ms\s*Pin 24h$/)
      assert.equal(await pinIt(page).count(), 1, "Pin 24h for the server the routes are on")
      assert.equal(await pinIt(page).getAttribute("title"), "Pin Amsterdam for 24h (failover stays active)", "its tip names the server")
      assert.equal(await focused(search(page)), true, "the keys in the search")
      const [bar, input] = await Promise.all([band(page).boundingBox(), search(page).boundingBox()])
      assert.ok(bar.y + bar.height <= input.y + 0.5, "the band above the search")
    } finally {
      await close()
    }
  })

  test("17. one press on a row pins it for the length Pin for has chosen and closes the menu, with no stage and no Cancel", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await head(page).waitFor()
      assert.equal(await band(page).getByRole("button", { name: "Cancel" }).count(), 0, "nothing to cancel")
      await row(page, "Paris").click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-par").length === 1, "the one press pins Paris")
      assert.deepEqual(pressedFor("l-par"), [86400], "for 24h, the length the menu opens on")
      assert.equal(anyPress().length, 1, "one press")
      assert.equal(await focused(line(page, "EU")), true, "the keys on EU's pin")
    } finally {
      await close()
    }
  })

  test("17. a menu opens with no highlight drawn, where Enter in its search pins nothing, until the keys, the pointer or a search move it", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await head(page).waitFor()
      await page.mouse.move(0, 0)
      await painted(page)
      assert.equal(await drawnHighlight(page), 0, "no row drawn as highlighted")
      await page.keyboard.press("Enter")
      await painted(page)
      assert.equal(anyPress().length, 0, "Enter pins nothing")
      assert.equal(await menu(page).isVisible(), true, "and leaves the menu open")
      await page.keyboard.press("ArrowDown")
      await until(async () => (await drawnHighlight(page)) === 1, "the keys draw the highlight")
      await line(page, "EU").click()
      await menu(page).waitFor({ state: "detached" })
      await line(page, "EU").click()
      await head(page).waitFor()
      await painted(page)
      assert.equal(await drawnHighlight(page), 0, "opened again, none drawn")
      await search(page).fill("Par")
      await until(async () => (await drawnHighlight(page)) === 1, "a search draws it")
      await page.keyboard.press("Enter")
      await until(() => presses("l-par").length === 1, "Enter pins the match")
    } finally {
      await close()
    }
  })

  test("17. the pointer over the menu's head or a row that takes no press moves no highlight, so Enter in the search still pins nothing; over a row that takes one it does", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await head(page).waitFor()
      const off = menu(page).locator('[cmdk-item][aria-disabled="true"]').first()
      await off.waitFor()
      for (const over of [off, head(page), off]) {
        const box = await over.boundingBox()
        /* One move each, so the pointer crosses no row between. */
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        await page.mouse.move(box.x + box.width / 2 + 3, box.y + box.height / 2 + 1)
      }
      await painted(page)
      assert.equal(await drawnHighlight(page), 0, "no row drawn as highlighted")
      assert.equal(await focused(search(page)), true, "the keys in the search")
      await page.keyboard.press("Enter")
      await painted(page)
      assert.equal(anyPress().length, 0, "Enter pins nothing")
      assert.equal(await menu(page).isVisible(), true, "and leaves the menu open")
      await row(page, "Paris").hover()
      await until(async () => (await drawnHighlight(page)) === 1, "the pointer over Paris draws the highlight")
      await page.keyboard.press("Enter")
      await until(() => presses("l-par").length === 1, "Enter pins the row the pointer is on")
      assert.equal(anyPress().length, 1, "one press")
    } finally {
      await close()
    }
  })

  test("17. on a pin, a press on another row moves the pin there for the pin's own length, and the pinned row is tagged Pinned", async () => {
    owners()
    prefer("group", AURORA, "l-ams", 4)
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await returnToAuto(page).waitFor()
      assert.equal(await row(page, "Amsterdam").getAttribute("data-pinned"), "true")
      assert.equal(await row(page, "Amsterdam").locator("[data-slot=pinned-tag]").innerText(), "Pinned")
      const pill = (el) => parseFloat(getComputedStyle(el).borderTopLeftRadius) >= el.offsetHeight / 2
      assert.equal(await row(page, "Amsterdam").locator("[data-slot=pinned-tag]").evaluate(pill), true, "Pinned is a pill, as New is")
      assert.equal(await row(page, "Amsterdam").locator("[data-slot=in-use-tag]").evaluate(pill), true, "and so is In use")
      for (const other of ["Frankfurt", "Paris"]) assert.equal(await row(page, other).locator("[data-slot=pinned-tag]").count(), 0, `${other} untagged`)
      assert.equal(await chosenHold(page), "4h", "Pin for on the pin's own length")
      await row(page, "Paris").click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-par").length === 1, "Paris pressed")
      assert.deepEqual(pressedFor("l-par"), [14400])
      assert.equal(unpicks().length, 0, "no Return to auto")
    } finally {
      await close()
    }
  })

  test("17. a pinned menu opens with the keys in its search, never on Return to auto, so an Enter held from the line unpins nothing", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      await line(page, "EU").focus()
      await page.keyboard.down("Enter")
      await search(page).waitFor()
      await held(page, 400)
      await page.keyboard.up("Enter")
      await painted(page)
      assert.equal(await returnToAuto(page).count() + await pinIt(page).count() > 0, true, "the band stands")
      assert.equal(unpicks().length, 0, "nothing unpinned")
      assert.equal(anyPress().length, 0, "nothing pressed")
      await closeMenu(page)
      await line(page, "EU").click()
      await returnToAuto(page).waitFor()
      assert.equal(await focused(search(page)), true, "opened by the pointer, the keys in the search too")
    } finally {
      await close()
    }
  })

  test("17. Return to auto drops the pin and moves no slot, its spinner in its place while it is out; an Enter held on it sends one, and the keys go back to the search as it goes, the menu open", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const endsAt = daemon.groups().find((g) => g.id === AURORA).preferred.endsAt
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await returnToAuto(page).waitFor()
      assert.match(await band(page).innerText(), /^Amsterdam\s*·\s*1d left\s*Return to auto$/, "the pinned server, when the pin ends, and Return to auto in words")
      assert.equal(await setTo(page, "24h").count() + await pinIt(page).count(), 0, "no Pin beside the pin's own length")
      assert.equal(await band(page).getByText("1d left", { exact: true }).getAttribute("aria-label"), "ends in 1 day")
      let release
      const released = new Promise((r) => { release = r })
      await page.route((url) => url.pathname.includes("/preferred/"), async (route) => { await released; await route.continue().catch(() => {}) }, { times: 1 })
      await search(page).focus()
      await page.keyboard.press("Shift+Tab")
      assert.equal(await focused(returnToAuto(page)), true, "Shift+Tab from the search reaches Return to auto")
      await page.keyboard.down("Enter")
      await held(page, 400)
      await page.keyboard.up("Enter")
      await until(async () => (await returnToAuto(page).getAttribute("aria-busy")) === "true", "Return to auto's spinner")
      for (const other of ["Frankfurt", "Paris"]) assert.equal(await busy(row(page, other)), true, `${other} waits`)
      release()
      await returnToAuto(page).waitFor({ state: "detached" })
      await until(async () => (await band(page).getAttribute("data-band")) === "auto", "the band back on Auto")
      assert.deepEqual(unpicks().map((r) => r.path + r.search), [`/proxy/api/groups/${AURORA}/preferred/l-ams?endsAt=${encodeURIComponent(endsAt)}`], "one DELETE with the view's endsAt, however long Enter was held")
      assert.equal(anyPress().length, 0, "no press")
      assert.equal(await menu(page).isVisible(), true, "the menu stays open")
      await painted(page)
      assert.equal(await focused(search(page)), true, "the keys back in the search, not on the page")
      await page.keyboard.type("Par")
      assert.deepEqual(await menu(page).getByRole("option").locator("[data-slot=option-name]").allInnerTexts(), ["Paris"], "so the first letters typed filter it")
      await closeMenu(page)
      for (const slot of ["EU", "Home"]) assert.match(await says(page, slot).innerText(), /Amsterdam/, `${slot} stays on the server`)
      assert.deepEqual(await pinned(page), [], "no box holds a pin once it is dropped")
    } finally {
      await close()
    }
  })

  test("17. Enter on a row found by keys pins it once, however long it is held, and the keys go to the box's pin", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").focus()
      await page.keyboard.press("Enter")
      await search(page).waitFor()
      await page.keyboard.type("Paris")
      await page.keyboard.down("Enter")
      await held(page, 400)
      await page.keyboard.up("Enter")
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-par").length === 1, "Enter pins")
      await painted(page)
      assert.equal(anyPress().length, 1, "one press")
      assert.equal(await focused(line(page, "EU")), true, "the keys on EU's pin")
    } finally {
      await close()
    }
  })

  test("17. Return to auto pressed by touch gives the keys to Auto's Pin, a button, not the search, so no keyboard rises over the list", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("", { width: 390, touch: true })
    try {
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      await line(page, "EU").tap()
      await returnToAuto(page).tap()
      await until(async () => (await band(page).getAttribute("data-band")) === "auto", "the band back on Auto")
      await painted(page)
      assert.equal(await band(page).locator("[data-slot=switch-band-pin]").evaluate((el) => el === document.activeElement && el.tagName === "BUTTON" && /^Pin /.test(el.textContent)), true, "the keys on Auto's Pin")
      assert.equal(await menu(page).isVisible(), true, "the menu stays open")
    } finally {
      await close()
    }
  })

  test("17. a box no pass vouches for keeps its line with the name muted and its pin, says Last active server, and its menu has Return to auto", async () => {
    owners()
    daemon.set({ catalogue: auroraWithDown("l-ams") })
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      for (const id of ["eu", "home"]) daemon.changeSlot(id, { appliedServer: null, runtime: { ...daemon.slot(id).runtime, phase: "unknown", applied: { kind: "down", reason: "unselected" } } })
      await until(async () => /^Last active server of .+: Amsterdam$/.test((await says(page, "EU").getAttribute("title")) ?? ""), "the last known server")
      assert.deepEqual(await pinned(page), ["EU", "Home"], "the pin stands on both boxes")
      assert.equal(await tile(page, "EU").getByRole("status").count(), 0, "nothing waits or spins")
      assert.equal(await says(page, "EU").getByText("Amsterdam").evaluate((el) => el.closest(".text-muted-foreground") !== null), true, "the name in the muted ink")
      await dot(tile(page, "EU"), "Serving · Offline · Not responding").waitFor()
      await says(page, "EU").hover()
      await page.locator("[data-radix-popper-content-wrapper]").getByText("Last active server", { exact: true }).waitFor()
      await page.mouse.move(0, 0)
      await line(page, "EU").click()
      await row(page, "Paris").waitFor()
      await page.waitForTimeout(400)
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").getByText("Last active server", { exact: true }).isVisible(), false, "the line's card never stands over its menu")
      assert.equal(await busy(row(page, "Amsterdam")), true, "the row the boxes draw takes no press")
      await returnToAuto(page).waitFor()
      assert.equal(await busy(row(page, "Paris")), false, "another server takes a press")
      await row(page, "Amsterdam").click({ force: true })
      await page.waitForTimeout(300)
      assert.equal(presses("l-ams").length, 0, "no second pin of the server the boxes draw")
    } finally {
      await close()
    }
  })

  /** EU's slot as the daemon holds it, and a pass that reads nothing of it, which leaves its line on the last known server. */
  const unread = () => {
    const read = daemon.slot("eu")
    return { unknown: () => daemon.changeSlot("eu", { appliedServer: null, runtime: { ...read.runtime, phase: "unknown", applied: { kind: "down", reason: "unselected" } } }), confirm: () => daemon.changeSlot("eu", { appliedServer: read.appliedServer, runtime: read.runtime }) }
  }
  const lastKnown = (page) => tile(page, "EU").locator('[data-slot=switch-line][title^="Last active server of "]')
  const lastKnownCard = (page) => page.locator("[data-radix-popper-content-wrapper]").getByText("Last active server", { exact: true })

  test("17. a read that confirms the last known server keeps the pin's focus, so Enter opens its menu", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      const slot = unread()
      slot.unknown()
      await lastKnown(page).waitFor()
      await line(page, "EU").focus()
      slot.confirm()
      await lastKnown(page).waitFor({ state: "detached" })
      assert.equal(await focused(line(page, "EU")), true, "the pin keeps its focus")
      await page.keyboard.press("Enter")
      await returnToAuto(page).waitFor()
    } finally {
      await close()
    }
  })

  /** Where the pointer rests when a read confirms the last known server: the line, which stays, or the card, which goes with no leave heard. */
  const confirmedUnder = [["chromium", "line", lastKnown], ["chromium", "card", lastKnownCard], ["webkit", "card", lastKnownCard]]
  for (const [engine, where, under] of confirmedUnder) {
    test(`17. in ${engine}, a read that confirms the last known server under the pointer on its ${where} ends the card, so a later unknown read opens none the pointer has left`, async () => {
      owners()
      prefer("group", AURORA, "l-ams")
      const { page, close } = await open("", { engine })
      try {
        await until(async () => (await pinned(page)).length === 2, "the pin held")
        const slot = unread()
        slot.unknown()
        await lastKnown(page).hover()
        await lastKnownCard(page).waitFor()
        await under(page).hover()
        await page.waitForTimeout(400)
        slot.confirm()
        await lastKnownCard(page).waitFor({ state: "detached" })
        await page.mouse.move(0, 0)
        await page.waitForTimeout(300)
        slot.unknown()
        await lastKnown(page).waitFor()
        await page.waitForTimeout(650)
        assert.equal(await lastKnownCard(page).isVisible(), false, "the card stays closed")
      } finally {
        await close()
      }
    })
  }

  test("17. the footer's Pin for offers 1h, 4h and 24h in equal widths, 24h each time the menu opens with no pin and the pin's own length with one, and the band says the length chosen", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await pinFor(page).waitFor()
      assert.deepEqual(await pinFor(page).getByRole("radio").allInnerTexts(), ["1h", "4h", "24h"], "no Always: a pin is never for good")
      assert.equal(await chosenHold(page), "24h")
      const widths = await pinFor(page).getByRole("radio").evaluateAll((items) => items.map((i) => Math.round(i.getBoundingClientRect().width)))
      assert.equal(new Set(widths).size, 1, `equal widths: ${widths}`)
      /* Its layout's height: the menu still zooms in as it opens. */
      const heights = await pinFor(page).getByRole("radio").evaluateAll((items) => items.map((i) => i.offsetHeight))
      assert.deepEqual(heights, [28, 28, 28], "the stock height of every segmented control")
      const [list, footer] = await Promise.all([menu(page).locator("[cmdk-list]").boundingBox(), pinFor(page).boundingBox()])
      assert.ok(list.y + list.height <= footer.y + 0.5, "under the list")
      await holdOf(page, "1h").click()
      await pinIt(page, "1h").waitFor()
      assert.equal(await pinIt(page, "24h").count(), 0)
      await holdOf(page, "4h").click()
      await pinIt(page, "4h").waitFor()
      await closeMenu(page)
      await line(page, "EU").click()
      await pinFor(page).waitFor()
      assert.equal(await chosenHold(page), "24h", "back to 24h as it opens again with no pin")
      await painted(page)
      assert.equal(anyPress().length, 0, "a length sends nothing")
      await holdOf(page, "4h").click()
      await row(page, "Paris").click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-par").length === 1, "Paris pinned")
      assert.deepEqual(pressedFor("l-par"), [14400])
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      await line(page, "EU").click()
      await returnToAuto(page).waitFor()
      assert.equal(await chosenHold(page), "4h", "opened on a pin, the pin's own length")
      await until(async () => /^Paris\s*·\s*4h left\s*Return to auto$/.test(await band(page).innerText()), "the pin, its 4h left and Return to auto, with no Pin 24h beside them")
      await holdOf(page, "24h").click()
      await setTo(page, "24h").waitFor()
      assert.equal(await pinIt(page, "24h").count(), 0, "Set to, never Pin, on a pin")
      await holdOf(page, "4h").click()
      await setTo(page, "24h").waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. a 4h pin reads 4h left on its box and in the band, and Return to auto keeps Pin for on 4h while the menu stays open, 24h when it opens again", async () => {
    owners()
    prefer("group", AURORA, "l-ams", 4)
    const { page, close } = await open("")
    try {
      await until(async () => (await line(page, "EU").innerText()).trim() === "4h left", "the box's pin says what is left")
      await line(page, "EU").click()
      await returnToAuto(page).waitFor()
      assert.match(await band(page).innerText(), /^Amsterdam\s*·\s*4h left\s*Return to auto$/)
      assert.equal(await chosenHold(page), "4h")
      await returnToAuto(page).click()
      await until(async () => (await band(page).getAttribute("data-band")) === "auto", "the band back on Auto")
      assert.equal(await chosenHold(page), "4h", "the length the reader saw stays")
      await pinIt(page, "4h").waitFor()
      await page.keyboard.press("Escape")
      await menu(page).waitFor({ state: "detached" })
      await line(page, "EU").click()
      await pinIt(page, "24h").waitFor()
      assert.equal(await chosenHold(page), "24h", "opened anew on Auto, 24h")
    } finally {
      await close()
    }
  })

  for (const theme of ["light", "dark"]) {
    test(`17. in ${theme} a box's pin takes the accent ground under the pointer, pinned or not, as every ghost button does`, async () => {
      owners()
      prefer("group", AURORA, "l-ams", 4)
      const { page, close } = await open("", { theme })
      try {
        const accent = await page.evaluate(() => {
          const probe = document.body.appendChild(Object.assign(document.createElement("div"), { style: "background: var(--accent)" }))
          const ground = getComputedStyle(probe).backgroundColor
          probe.remove()
          return ground
        })
        for (const slot of ["EU", "Lab"]) {
          await line(page, slot).hover()
          await until(async () => (await line(page, slot).evaluate((el) => getComputedStyle(el).backgroundColor)) === accent, `${slot}'s pin on the accent`)
        }
      } finally {
        await close()
      }
    })
  }

  test("17. at 360 × 800 a pinned menu of many servers, its Pin for wrapped onto two lines, stands whole inside the screen", async () => {
    owners()
    const many = Array.from({ length: 20 }, (_, i) => server(`l-${i + 1}`, `Node ${i + 1}x`, "NL", 10 + i))
    daemon.set({ catalogue: [...daemon.catalogue(), ...many] })
    const group = daemon.groups().find((g) => g.id === AURORA)
    daemon.set({ groups: new Map([[AURORA, { ...group, order: [...group.order, ...many.map((s) => s.id)] }]]) })
    prefer("group", AURORA, "l-ams", 4)
    const { page, close } = await open("", { width: 360, height: 800 })
    try {
      for (const slot of ["EU", "Home"]) {
        await line(page, slot).click()
        await returnToAuto(page).waitFor()
        await menu(page).evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
        const footer = menu(page).locator("[data-slot=menu-footer]")
        const hint = footer.getByText("Pick a server · pins for 4h", { exact: true })
        const [hintTop, toggleTop] = await Promise.all([hint, pinFor(page)].map((l) => l.evaluate((el) => el.getBoundingClientRect().top)))
        assert.ok(hintTop > toggleTop, `${slot}: the hint takes a line of its own`)
        const frame = await menu(page).locator("[data-slot=popover-content]").evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom } })
        const ends = await hint.evaluate((el) => el.getBoundingClientRect().bottom)
        assert.ok(frame.top >= 0 && frame.bottom <= 800, `${slot}: the menu stands inside the screen, ${JSON.stringify(frame)}`)
        assert.ok(ends <= frame.bottom, `${slot}: the hint inside the menu`)
        await page.keyboard.press("Escape")
        await menu(page).waitFor({ state: "detached" })
      }
    } finally {
      await close()
    }
  })

  for (const [hold, seconds] of [["1h", 3600], ["4h", 14400], ["24h", 86400]]) {
    test(`17. Pin ${hold} on Auto pins the server the routes are on where it is: one press for ${seconds} s, no box Switching, and the band then holds it for ${hold}`, async () => {
      owners()
      const { page, close } = await open("")
      try {
        await line(page, "EU").click()
        await pinFor(page).waitFor()
        if (hold !== "24h") await holdOf(page, hold).click()
        await pinIt(page, hold).click()
        await menu(page).waitFor({ state: "detached" })
        await until(() => presses("l-ams").length === 1, "the press")
        assert.deepEqual(pressedFor("l-ams"), [seconds])
        assert.equal(presses("l-ams")[0].contentType, "application/json")
        assert.equal(await switching(page, "EU", "Amsterdam").count(), 0, "no move to wait for")
        await until(async () => (await pinned(page)).length === 2, "the pin held on both boxes")
        for (const slot of ["EU", "Home"]) assert.match(await says(page, slot).innerText(), /Amsterdam/, `${slot} stays on the server`)
        await line(page, "EU").click()
        await returnToAuto(page).waitFor()
        assert.match(await band(page).innerText(), new RegExp(`^Amsterdam\\s*·\\s*${hold === "24h" ? "1d" : hold} left\\s*Return to auto$`))
        assert.equal(await chosenHold(page), hold, "Pin for on the pin's own length")
      } finally {
        await close()
      }
    })
  }

  test("17. a pin's band offers Return to auto, and Set to once Pin for has another length, whose press starts the pin's hold again on the same server", async () => {
    owners()
    prefer("group", AURORA, "l-ams", 1)
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      await line(page, "EU").click()
      await returnToAuto(page).waitFor()
      assert.match(await band(page).innerText(), /^Amsterdam\s*·\s*1h left\s*Return to auto$/)
      assert.equal(await chosenHold(page), "1h")
      assert.equal(await busy(row(page, "Amsterdam")), true, "the pinned row takes no press: the band's Set to is the way")
      await holdOf(page, "4h").click()
      assert.equal(await setTo(page, "4h").getAttribute("title"), "Pin Amsterdam for 4h (failover stays active)")
      await setTo(page, "4h").click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-ams").length === 1, "the press")
      assert.deepEqual(pressedFor("l-ams"), [14400])
      assert.equal(unpicks().length, 0, "nothing unpinned")
      await until(async () => Date.parse(daemon.groups().find((g) => g.id === AURORA).preferred?.endsAt ?? 0) > Date.now() + 3.9 * 3600e3, "the hold restarted for 4 hours")
      await line(page, "EU").click()
      await returnToAuto(page).waitFor()
      await until(async () => /^Amsterdam\s*·\s*4h left\s*Return to auto$/.test(await band(page).innerText()), "the band holds it for 4 hours")
    } finally {
      await close()
    }
  })

  test("17. All servers' footer ends in View servers under Pin for, past a thin border, and its Pin on Auto pins the server the routes are on", async () => {
    owners()
    const eu = daemon.slot("eu")
    daemon.set({ slots: new Map(daemon.slots().map((x) => [x.id, x.id === "eu" ? { ...eu, exit: { kind: "all" } } : x])) })
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      const way = menu(page).getByRole("link", { name: "View servers" })
      await way.waitFor()
      const [hold, link] = await Promise.all([pinFor(page).boundingBox(), way.boundingBox()])
      assert.ok(hold.y + hold.height <= link.y, "View servers under Pin for")
      assert.equal(await chosenHold(page), "24h")
      await holdOf(page, "1h").click()
      await pinIt(page, "1h").click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => requests("POST", "api/built-ins/all/preferred/l-ams").length === 1, "the press")
      assert.deepEqual(requests("POST", "api/built-ins/all/preferred/l-ams").map((r) => JSON.parse(r.body)), [{ seconds: 3600 }])
    } finally {
      await close()
    }
  })

  test("17. on the page's clock a pin's band says what is left, 1d left, then 2h, 5m, and 1m left under a minute, heard in whole words, and its boxes say it in their pin's name; nothing from the moment it ends", async () => {
    owners()
    const at = Date.now()
    /* The clock stops 5 s in, and the pin ends 15 s past the day from there, so the clock's half-minute ticks fall 10 to 20 s
     * either side of the end and only the end itself can take it. */
    const base = at + 5_000
    const left = 24 * 3600e3 + 15_000
    prefer("group", AURORA, "l-ams", (base + left - at) / 3600e3, at)
    const { page, close } = await open("", { clock: at })
    /** What EU's band says of the pin, as shown and as heard, or null with no pin. */
    const bandSays = async () => {
      await line(page, "EU").click()
      await head(page).waitFor()
      const time = band(page).locator("[aria-label^='ends ']")
      const said = (await time.count()) > 0 ? [await time.innerText(), await time.getAttribute("aria-label")] : null
      await closeMenu(page)
      return said
    }
    try {
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      await page.clock.pauseAt(base)
      assert.deepEqual(await bandSays(), ["1d left", "ends in 1 day"])
      assert.equal(await line(page, "EU").getAttribute("aria-label"), "Pinned, ends in 1 day")
      for (const [forward, shows, spoken] of [[left - 2 * 3600e3, "2h", "2 hours"], [115 * 60_000, "5m", "5 minutes"], [295_000, "1m", "1 minute"]]) {
        await page.clock.fastForward(forward)
        assert.deepEqual(await bandSays(), [`${shows} left`, `ends in ${spoken}`], `in ${shows}`)
        assert.deepEqual(await Promise.all(["EU", "Home"].map((slot) => line(page, slot).getAttribute("aria-label"))), [`Pinned, ends in ${spoken}`, `Pinned, ends in ${spoken}`], `the boxes at ${shows}`)
      }
      await page.clock.fastForward(6_000)
      await until(async () => (await pinned(page)).length === 0, "the pin to go at its end, not at the clock's next tick", 2_000)
      assert.equal(await bandSays(), null, "no pin in the band after the end")
      assert.match(await says(page, "EU").innerText(), /Amsterdam/, "the box still on the server until the daemon moves it")
    } finally {
      await close()
    }
  })

  test("17. while the owner's menu is open every pin of the owner is lit, and no box moves", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pin held")
      const heights = () => Promise.all(["EU", "Home", "Lab"].map(async (slot) => (await tile(page, slot).boundingBox()).height))
      const before = await heights()
      await line(page, "EU").click()
      await head(page).waitFor()
      await page.mouse.move(0, 0)
      assert.deepEqual(await heights(), before, "no box changes height under the menu")
      const ground = (slot) => line(page, slot).evaluate((l) => getComputedStyle(l).backgroundColor)
      await until(async () => (await ground("Home")) === (await ground("EU")), "Home's pin to take the open pin's ground")
      assert.notEqual(await ground("Lab"), await ground("EU"), "Lab, on another owner, is not lit")
      await closeMenu(page)
      await page.mouse.move(0, 0)
      await until(async () => (await ground("Home")) === (await ground("Lab")), "closed, Home is no longer lit")
    } finally {
      await close()
    }
  })

  test("17. the menu's head is one line: the owner's name in the plain ink, then the slots a pin moves when two or more follow it, beside Ping and Stability", async () => {
    owners()
    const { page, close } = await open("")
    const heads = async (slot) => {
      await line(page, slot).click()
      await head(page).waitFor()
      const laid = await head(page).evaluate((h) => {
        const title = h.firstElementChild.firstElementChild
        const name = title.firstElementChild
        const [ping] = [...h.querySelectorAll("span")].filter((e) => e.textContent === "Ping")
        const [t, p] = [title.getBoundingClientRect(), ping.getBoundingClientRect()]
        const lines = Math.round(t.height / parseFloat(getComputedStyle(title).lineHeight))
        return { text: title.textContent, rows: h.children.length, lines, level: Math.abs(t.bottom - p.bottom) <= 2, plain: getComputedStyle(name).color !== getComputedStyle(title).color }
      })
      await closeMenu(page)
      return laid
    }
    try {
      assert.deepEqual(await heads("EU"), { text: "All Aurora · EU and Home", rows: 1, lines: 1, level: true, plain: true }, "two slots: their names follow the owner's, muted, on Ping's line")
      assert.deepEqual(await heads("Lab"), { text: "Aurora", rows: 1, lines: 1, level: true, plain: true }, "a source with one slot: its name alone")
      daemon.changeSlot("home", { exit: { kind: "source", source: "aurora" } })
      await until(async () => (await heads("EU")).text === "All Aurora", "one slot on the group: its name alone")
      await line(page, "EU").click()
      await head(page).waitFor()
      const hint = menu(page).locator("[data-slot=menu-footer]").getByText("Pick a server · pins for 24h", { exact: true })
      assert.equal(await hint.count(), 1, "the footer says a press of a row pins it, and for how long")
      assert.doesNotMatch((await menu(page).innerText()).replace("Pick a server · pins for 24h", ""), /Pick|for now|Manual|Pinned/, "nothing else in the menu speaks of a pin before one")
    } finally {
      await close()
    }
  })

  test("17. on a phone the head with one slot and with five stays clear of the columns' heads and is cut nowhere", async () => {
    for (const five of [false, true]) {
      owners()
      if (five) for (const [id, name] of [["eu", "Living room"], ["home", "Office upstairs"], ["lab", "Kids tablet"], ["office", "Travel router"], ["kids", "Home"]]) {
        const x = daemon.slot(id)
        daemon.changeSlot(id, { name, exit: { kind: "group", group: AURORA }, status: "serving", server: "l-ams", appliedServer: "l-ams", runtime: { ...x.runtime, applied: { kind: "up", server: "l-ams" } } })
      } else daemon.changeSlot("home", { exit: { kind: "source", source: "aurora" } })
      const { page, close } = await open("", { width: 390 })
      try {
        await page.locator("[data-slot=switch-pin]").first().click()
        await head(page).waitFor()
        const laid = await head(page).evaluate((h) => {
          const who = h.firstElementChild.firstElementChild
          const [ping] = [...h.querySelectorAll("span")].filter((e) => e.textContent === "Ping")
          const [w, p] = [who.getBoundingClientRect(), ping.getBoundingClientRect()]
          const lines = Math.round(w.height / parseFloat(getComputedStyle(who).lineHeight))
          return { whole: who.scrollWidth <= who.clientWidth && h.scrollWidth <= h.clientWidth, clear: p.left >= w.right - 0.5, inside: w.right <= h.getBoundingClientRect().right + 0.5, lines }
        })
        assert.deepEqual({ ...laid, lines: laid.lines > 1 }, { whole: true, clear: true, inside: true, lines: five }, five ? "five slots wrap beside the columns' heads" : "one slot on one line")
        if (five) assert.equal(await head(page).locator(":scope > span > span").first().textContent(), "All Aurora · Living room, Office upstairs, Kids tablet, Travel router and Home")
      } finally {
        await close()
      }
    }
  })

  test("17. a pool with servers and none up is Offline with how many are online, on its box and in its band, and its pin still opens it; an empty one is No servers with the way to its page", async () => {
    owners()
    const down = (id) => ({ ...daemon.slot(id), status: "failed", downReason: "noUsableServer", server: null, appliedServer: null, runtime: { ...daemon.slot(id).runtime, applied: { kind: "down", reason: "noUsableServer" } } })
    daemon.set({
      catalogue: daemon.catalogue().map((l) => (l.source === "aurora" ? { ...l, health: { ...l.health, verdict: "failed" } } : l)),
      slots: new Map(daemon.slots().map((x) => [x.id, x.id === "eu" || x.id === "home" ? down(x.id) : x])),
    })
    const { page, close } = await open("")
    try {
      const eu = tile(page, "EU").locator("[data-slot=slot-line]")
      await eu.getByText("Offline", { exact: true }).waitFor()
      assert.match(await eu.innerText(), /^Offline\s*0 of 3 online$/, "noUsableServer of a full pool is Offline, never No servers")
      assert.equal(await says(page, "EU").getAttribute("title"), "Server of All Aurora: Offline · 0 of 3 online")
      await line(page, "EU").click()
      await head(page).waitFor()
      assert.equal(await band(page).getAttribute("data-band"), "offline")
      assert.equal((await band(page).innerText()).replace(/\s+/g, " ").trim(), "Offline · 0 of 3 online")
      assert.equal(await busy(row(page, "Paris")), false, "a server takes a press, which can bring the pool back")
      await closeMenu(page)
    } finally {
      await close()
    }
    const aurora = daemon.groups().find((g) => g.id === AURORA)
    daemon.set({ catalogue: [], groups: new Map([[AURORA, { ...aurora, resolved: [], order: [], firstChoice: null }]]), slots: new Map([["eu", down("eu")]]) })
    const empty = await open("")
    try {
      const eu = tile(empty.page, "EU").locator("[data-slot=slot-line]")
      await eu.getByText("No servers", { exact: true }).waitFor()
      assert.equal(await eu.getByRole("link", { name: "Open" }).getAttribute("href"), `/proxy/groups/${AURORA}`, "the way to the group's page")
      assert.equal(await line(empty.page, "EU").count(), 0, "an empty pool has no pin")
      assert.doesNotMatch(await eu.innerText(), /online/)
    } finally {
      await empty.close()
    }
  })
})
