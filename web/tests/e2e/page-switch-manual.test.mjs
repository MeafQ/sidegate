// The page end to end against the fake daemon: a manual pick of a group's or a source's server, the band atop its menu, a row's one
// press that switches to it, Set to and Back to Auto.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { server } from "./fake-daemon.mjs"
import { servePage, auroraWithDown, board, daemon, dot, open, requests, tile, until } from "./page-harness.mjs"
import {
  anyPress, AURORA, backToAuto, band, busy, chosenHold, holdOf, inUse, line, manualLeft, menu, owners, painted, switchFor, pressedFor, presses, row, says, setTo, switching,
} from "./switch-harness.mjs"

servePage()

describe("a manual pick of a group's or a source's server", () => {
  /** The owner's manual pick of `server`, ending `hours` from `at`, as the daemon holds it; the view names it while a slot is on it. */
  const prefer = (kind, id, server, hours = 24, at = Date.now()) => {
    const store = kind === "group" ? daemon.groups().find((g) => g.id === id) : daemon.source(id)
    daemon.changeOwner(kind, id, { preferred: server && { server, endsAt: new Date(at + hours * 3600e3).toISOString() }, ...(kind === "group" && { order: store.order }) })
  }
  /** Which boxes show a manual pick that holds, of every box with a server line on the board. */
  const pinned = async (page) => {
    const held = []
    for (const slot of ["EU", "Home", "Lab"]) if ((await line(page, slot).getAttribute("data-manual")) === "true") held.push(slot)
    return held
  }
  const head = (page) => menu(page).locator("[cmdk-group-heading]")
  const search = (page) => menu(page).locator("[cmdk-input]")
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

  test("17. the line is one ghost control the tile's row wide, 28px tall, at every width", async () => {
    owners()
    for (const width of [1440, 360]) {
      const { page, close } = await open("", { width })
      try {
        await line(page, "EU").waitFor()
        const laid = await line(page, "EU").evaluate((el) => {
          const [r, row] = [el.getBoundingClientRect(), el.closest("[data-slot=slot-line]").getBoundingClientRect()]
          return { height: r.height, wide: Math.round(r.width - row.width), variant: el.dataset.variant }
        })
        assert.deepEqual(laid, { height: 28, wide: 12, variant: "ghost" }, `${width} px: the row's width and 6px past each edge, as a ghost button's padding`)
      } finally {
        await close()
      }
    }
  })

  test("17. at 360 px every row of the menu is one line of one height, the row in use and the manual row marked in their lead, with no tag under the name", async () => {
    owners()
    const { page, close } = await open("", { width: 360, touch: true })
    /** Each row's height, and whether its name is on one line. */
    const rows = () => menu(page).getByRole("option").evaluateAll((items) => items.map((el) => {
      const name = el.querySelector("[data-slot=option-name]")
      return { height: Math.round(el.getBoundingClientRect().height), oneLine: name.getClientRects().length === 1 && name.getBoundingClientRect().height < 1.5 * parseFloat(getComputedStyle(name).lineHeight) }
    }))
    try {
      await line(page, "EU").tap()
      await inUse(page).waitFor()
      assert.equal(await band(page).count(), 0, "no band on Auto")
      assert.equal(await inUse(page).locator("[role=img] svg.lucide-check").count(), 1, "the row in use leads with the check")
      let laid = await rows()
      assert.ok(laid.every((r) => r.oneLine && r.height === laid[0].height), `every row one line, one height: ${JSON.stringify(laid)}`)
      await closeMenu(page)
      prefer("group", AURORA, "l-ams")
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      await line(page, "EU").tap()
      await backToAuto(page).waitFor()
      assert.equal(await row(page, "Amsterdam").locator("[role=img][aria-label=Manual] svg.lucide-timer").count(), 1, "the manual row leads with the timer")
      laid = await rows()
      assert.ok(laid.every((r) => r.oneLine && r.height === laid[0].height), `manual, every row one line, one height: ${JSON.stringify(laid)}`)
    } finally {
      await close()
    }
  })

  test("17. at 360 × 800 a manual band has its timer, the server's whole name and 4h left on one line, Set to and Back to Auto on a line of their own, and the menu inside the screen", async () => {
    owners()
    daemon.set({ catalogue: daemon.catalogue().map((s) => (s.id === "l-ams" ? { ...s, label: "Netherlands · proxy", name: null } : s)) })
    prefer("group", AURORA, "l-ams", 4)
    const { page, close } = await open("", { width: 360, height: 800, touch: true })
    try {
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      await line(page, "EU").tap()
      await backToAuto(page).waitFor()
      await holdOf(page, "24h").tap()
      await setTo(page, "24h").waitFor()
      /* A transition the tap cut short ends as cancelled. */
      await menu(page).evaluate((el) => Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)))
      const cut = band(page).locator(".truncate").first()
      assert.equal(await cut.innerText(), "Netherlands · proxy")
      assert.equal(await cut.evaluate((el) => el.scrollWidth <= el.clientWidth), true, "the band's server name is whole")
      const box = (l) => l.evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } })
      const [name, left, set, back, frame] = await Promise.all([cut, band(page).getByText("4h left", { exact: true }), setTo(page, "24h"), backToAuto(page), menu(page).locator("[data-slot=popover-content]")].map(box))
      assert.ok(Math.abs(left.top - name.top) < 4, "4h left on the name's line")
      assert.ok(set.top >= name.bottom && back.top >= name.bottom, "Set to and Back to Auto under it")
      assert.ok(Math.abs(set.top - back.top) < 1 && back.left - set.right >= 4, `Set to and Back to Auto side by side, ${back.left - set.right}px apart`)
      assert.ok(frame.top >= 0 && frame.bottom <= 800, `the menu stands inside the screen, ${JSON.stringify(frame)}`)
    } finally {
      await close()
    }
  })

  test("17. Switch for is a stock toggle group: an arrow moves the keys along its lengths and chooses none, Space or Enter chooses the one the keys are on", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await inUse(page).waitFor()
      await holdOf(page, "1h").focus()
      await page.keyboard.press("ArrowRight")
      await until(() => holdOf(page, "4h").evaluate((el) => el === document.activeElement), "ArrowRight takes the keys to 4h")
      assert.equal(await chosenHold(page), "1h", "and chooses nothing")
      await page.keyboard.press("Space")
      await until(async () => (await chosenHold(page)) === "4h", "Space chooses 4h")
      await page.keyboard.press("ArrowRight")
      await until(() => holdOf(page, "24h").evaluate((el) => el === document.activeElement), "ArrowRight again takes the keys to 24h")
      await page.keyboard.press("Enter")
      await until(async () => (await chosenHold(page)) === "24h", "Enter chooses 24h")
      await painted(page)
      assert.equal(anyPress().length, 0, "a length sends nothing")
    } finally {
      await close()
    }
  })

  test("17. a manual pick that holds puts the timer and what is left on every box of its owner, heard as Manual with when it ends, and on no other box", async () => {
    owners()
    const lab = daemon.slot("lab")
    daemon.set({ slots: new Map(daemon.slots().map((x) => [x.id, x.id === "lab" ? { ...lab, server: "l-ams", appliedServer: "l-ams", runtime: { ...lab.runtime, applied: { kind: "up", server: "l-ams" } } } : x])) })
    const { page, close } = await open("")
    try {
      await line(page, "EU").waitFor()
      assert.deepEqual(await pinned(page), [], "no manual pick, none held")
      assert.equal(await line(page, "EU").getAttribute("aria-label"), "Server of All Aurora: Amsterdam")
      assert.doesNotMatch(await board(page).innerText(), /Manual|Pinned|left|for now/, "nothing on the board speaks of a manual pick before one")
      assert.equal(await board(page).locator("svg.lucide-timer").count(), 0, "and no timer")
      prefer("group", AURORA, "l-ams")
      await until(async () => (await pinned(page)).length === 2, "the group's boxes to show the pick")
      assert.deepEqual(await pinned(page), ["EU", "Home"], "the group's boxes, not Lab, on the same server by its source")
      assert.equal(await line(page, "EU").getAttribute("aria-label"), "Server of All Aurora: Amsterdam. Manual, ends in 1 day")
      assert.equal(await manualLeft(page, "EU").innerText(), "1d left", "what is left beside the timer")
      assert.equal(await manualLeft(page, "EU").locator("svg.lucide-timer").count(), 1, "the timer")
      assert.equal(await line(page, "EU").locator("svg.lucide-pin").count(), 0, "no pin")
      assert.equal(await line(page, "Lab").getAttribute("aria-label"), "Server of Aurora: Amsterdam", "Lab's own owner holds no pick")
      prefer("group", AURORA, null)
      prefer("source", "aurora", "l-ams")
      await until(async () => (await pinned(page)).join() === "Lab", "a source's pick on its own box alone")
    } finally {
      await close()
    }
  })

  test("17. on Auto the menu has no band: it opens at its search, the keys in it, and the rows keep the daemon's order, the one in use marked in place with the check and the medium weight", async () => {
    owners({ order: ["l-par", "l-fra", "l-ams"] })
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await head(page).waitFor()
      assert.equal(await band(page).count(), 0, "no band")
      assert.equal(await focused(search(page)), true, "the keys in the search")
      const [frame, input] = await Promise.all([menu(page).locator("[data-slot=popover-content]").boundingBox(), search(page).boundingBox()])
      assert.ok(input.y - frame.y < 16, "the search at the menu's top")
      assert.deepEqual(await menu(page).getByRole("option").locator("[data-slot=option-name]").allInnerTexts(), ["Paris", "Frankfurt", "Amsterdam"], "the failover order, the row in use where it ranks")
      assert.deepEqual(await menu(page).locator("[cmdk-item][data-current=true] [data-slot=option-name]").allInnerTexts(), ["Amsterdam"], "Amsterdam, which the routes are on, is marked")
      const look = await inUse(page).evaluate((el) => ({ weight: getComputedStyle(el).fontWeight, check: el.querySelector("svg.lucide-check") !== null, said: el.querySelector("[role=img]")?.getAttribute("aria-label"), disabled: el.getAttribute("aria-disabled") }))
      assert.deepEqual(look, { weight: "500", check: true, said: "In use: EU, Home", disabled: "false" }, "the check, the medium weight, said as in use, and it takes a press")
      for (const other of ["Paris", "Frankfurt"]) assert.equal(await row(page, other).evaluate((el) => getComputedStyle(el).fontWeight), "400", `${other} in the plain weight`)
      assert.equal(await menu(page).locator("[data-slot=pinned-tag], [data-slot=manual-tag], [data-slot=in-use-tag]").count(), 0, "no tag pills")
    } finally {
      await close()
    }
  })

  for (const [hold, seconds] of [["1h", 3600], ["4h", 14400], ["24h", 86400]]) {
    test(`17. on Auto a press of the row in use holds it where it is for ${hold}: one press for ${seconds} s, no box Switching, and the band then holds it for ${hold}`, async () => {
      owners()
      const { page, close } = await open("")
      try {
        await line(page, "EU").click()
        await switchFor(page).waitFor()
        if (hold !== "1h") await holdOf(page, hold).click()
        await inUse(page).click()
        await menu(page).waitFor({ state: "detached" })
        await until(() => presses("l-ams").length === 1, "the press")
        assert.deepEqual(pressedFor("l-ams"), [seconds])
        assert.equal(presses("l-ams")[0].contentType, "application/json")
        assert.equal(await switching(page, "EU", "Amsterdam").count(), 0, "no move to wait for")
        await until(async () => (await pinned(page)).length === 2, "the pick held on both boxes")
        for (const slot of ["EU", "Home"]) assert.match(await says(page, slot).innerText(), /Amsterdam/, `${slot} stays on the server`)
        await line(page, "EU").click()
        await backToAuto(page).waitFor()
        assert.match(await band(page).innerText(), new RegExp(`^Amsterdam\\s*·\\s*${hold === "24h" ? "1d" : hold} left\\s*Back to Auto$`))
        assert.equal(await chosenHold(page), hold, "Switch for on the pick's own length")
        const manualRow = row(page, "Amsterdam")
        assert.deepEqual(await manualRow.evaluate((el) => ({ manual: el.dataset.manual, weight: getComputedStyle(el).fontWeight, timer: el.querySelector("svg.lucide-timer") !== null })), { manual: "true", weight: "500", timer: true }, "the manual row leads with the timer")
      } finally {
        await close()
      }
    })
  }

  test("17. one press on a row switches to it for the length Switch for has chosen and closes the menu, with no stage and no Cancel", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await head(page).waitFor()
      assert.equal(await band(page).getByRole("button", { name: "Cancel" }).count(), 0, "nothing to cancel")
      await row(page, "Paris").click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-par").length === 1, "the one press switches to Paris")
      assert.deepEqual(pressedFor("l-par"), [3600], "for 1h, the length the menu opens on")
      assert.equal(anyPress().length, 1, "one press")
      assert.equal(await focused(line(page, "EU")), true, "the keys on EU's line")
    } finally {
      await close()
    }
  })

  test("17. a menu opens with no highlight drawn, where Enter in its search switches nothing, until the keys, the pointer or a search move it", async () => {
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
      assert.equal(anyPress().length, 0, "Enter switches nothing")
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
      await until(() => presses("l-par").length === 1, "Enter switches to the match")
    } finally {
      await close()
    }
  })

  test("17. the pointer over the menu's head moves no highlight, so Enter in the search still switches nothing; over a row it does", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await head(page).waitFor()
      const box = await head(page).boundingBox()
      await page.mouse.move(box.x + box.width / 4, box.y + box.height / 2)
      await page.mouse.move(box.x + box.width / 4 + 3, box.y + box.height / 2 + 1)
      await painted(page)
      assert.equal(await drawnHighlight(page), 0, "no row drawn as highlighted")
      assert.equal(await focused(search(page)), true, "the keys in the search")
      await page.keyboard.press("Enter")
      await painted(page)
      assert.equal(anyPress().length, 0, "Enter switches nothing")
      assert.equal(await menu(page).isVisible(), true, "and leaves the menu open")
      await row(page, "Paris").hover()
      await until(async () => (await drawnHighlight(page)) === 1, "the pointer over Paris draws the highlight")
      await page.keyboard.press("Enter")
      await until(() => presses("l-par").length === 1, "Enter switches to the row the pointer is on")
      assert.equal(anyPress().length, 1, "one press")
    } finally {
      await close()
    }
  })

  test("17. on a manual pick, a press on another row moves it there for the pick's own length, and the manual row leads with the timer", async () => {
    owners()
    prefer("group", AURORA, "l-ams", 4)
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await backToAuto(page).waitFor()
      assert.equal(await row(page, "Amsterdam").getAttribute("data-manual"), "true")
      assert.equal(await row(page, "Amsterdam").locator("svg.lucide-timer").count(), 1, "the timer in its lead")
      await row(page, "Amsterdam").getByRole("img", { name: "Manual", exact: true }).waitFor()
      for (const other of ["Frankfurt", "Paris"]) assert.equal(await row(page, other).locator("svg.lucide-timer, svg.lucide-pin").count(), 0, `${other} unmarked`)
      assert.equal(await chosenHold(page), "4h", "Switch for on the pick's own length")
      await row(page, "Paris").click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-par").length === 1, "Paris pressed")
      assert.deepEqual(pressedFor("l-par"), [14400])
      assert.equal(unpicks().length, 0, "no Back to Auto")
    } finally {
      await close()
    }
  })

  test("17. a manual menu opens with the keys in its search, never on Back to Auto, so an Enter held from the line ends nothing", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      await line(page, "EU").focus()
      await page.keyboard.down("Enter")
      await search(page).waitFor()
      await held(page, 400)
      await page.keyboard.up("Enter")
      await painted(page)
      assert.equal(await backToAuto(page).count(), 1, "the band stands")
      assert.equal(unpicks().length, 0, "nothing ended")
      assert.equal(anyPress().length, 0, "nothing pressed")
      await closeMenu(page)
      await line(page, "EU").click()
      await backToAuto(page).waitFor()
      assert.equal(await focused(search(page)), true, "opened by the pointer, the keys in the search too")
    } finally {
      await close()
    }
  })

  test("17. Back to Auto drops the manual pick and moves no slot, its spinner in its place while it is out; an Enter held on it sends one, and the keys go back to the search as the band goes, the menu open", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const endsAt = daemon.groups().find((g) => g.id === AURORA).preferred.endsAt
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await backToAuto(page).waitFor()
      assert.match(await band(page).innerText(), /^Amsterdam\s*·\s*1d left\s*Back to Auto$/, "the manual server, when the pick ends, and Back to Auto in words")
      assert.equal(await band(page).getByRole("img", { name: "Manual", exact: true }).count(), 1, "the band leads with the timer, heard as Manual")
      assert.equal(await backToAuto(page).locator("svg.lucide-undo-2").count(), 1, "Back to Auto's mark is the way back, no pin")
      assert.equal(await setTo(page, "24h").count(), 0, "no Set to on the pick's own length")
      assert.equal(await band(page).getByText("1d left", { exact: true }).getAttribute("aria-label"), "ends in 1 day")
      let release
      const released = new Promise((r) => { release = r })
      await page.route((url) => url.pathname.includes("/preferred/"), async (route) => { await released; await route.continue().catch(() => {}) }, { times: 1 })
      await search(page).focus()
      await page.keyboard.press("Shift+Tab")
      assert.equal(await focused(backToAuto(page)), true, "Shift+Tab from the search reaches Back to Auto")
      await page.keyboard.down("Enter")
      await held(page, 400)
      await page.keyboard.up("Enter")
      await until(async () => (await backToAuto(page).getAttribute("aria-busy")) === "true", "Back to Auto's spinner")
      for (const other of ["Frankfurt", "Paris"]) assert.equal(await busy(row(page, other)), true, `${other} waits`)
      release()
      await backToAuto(page).waitFor({ state: "detached" })
      await until(async () => (await band(page).count()) === 0, "no band on Auto")
      assert.deepEqual(unpicks().map((r) => r.path + r.search), [`/proxy/api/groups/${AURORA}/preferred/l-ams?endsAt=${encodeURIComponent(endsAt)}`], "one DELETE with the view's endsAt, however long Enter was held")
      assert.equal(anyPress().length, 0, "no press")
      assert.equal(await menu(page).isVisible(), true, "the menu stays open")
      await painted(page)
      assert.equal(await focused(search(page)), true, "the keys back in the search, not on the page")
      await page.keyboard.type("Par")
      assert.deepEqual(await menu(page).getByRole("option").locator("[data-slot=option-name]").allInnerTexts(), ["Paris"], "so the first letters typed filter it")
      await closeMenu(page)
      for (const slot of ["EU", "Home"]) assert.match(await says(page, slot).innerText(), /Amsterdam/, `${slot} stays on the server`)
      assert.deepEqual(await pinned(page), [], "no box holds a manual pick once it is dropped")
    } finally {
      await close()
    }
  })

  test("17. Enter on a row found by keys switches to it once, however long it is held, and the keys go to the box's line", async () => {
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
      await until(() => presses("l-par").length === 1, "Enter switches")
      await painted(page)
      assert.equal(anyPress().length, 1, "one press")
      assert.equal(await focused(line(page, "EU")), true, "the keys on EU's line")
    } finally {
      await close()
    }
  })

  test("17. Back to Auto pressed by touch gives the keys to the search as the band goes, never the page, the menu open", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("", { width: 390, touch: true })
    try {
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      await line(page, "EU").tap()
      await backToAuto(page).tap()
      await until(async () => (await band(page).count()) === 0, "no band on Auto")
      await painted(page)
      assert.equal(await focused(search(page)), true, "the keys in the search")
      assert.equal(await menu(page).isVisible(), true, "the menu stays open")
    } finally {
      await close()
    }
  })

  test("17. a box no pass vouches for keeps its line with the name muted and its timer, says Last active server, and its menu has Back to Auto, its manual row a press that holds it again", async () => {
    owners()
    daemon.set({ catalogue: auroraWithDown("l-ams") })
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      for (const id of ["eu", "home"]) daemon.changeSlot(id, { appliedServer: null, runtime: { ...daemon.slot(id).runtime, phase: "unknown", applied: { kind: "down", reason: "unselected" } } })
      await until(async () => /^Last active server of .+: Amsterdam · Manual · ends in 1d \(failover stays active\)$/.test((await says(page, "EU").getAttribute("title")) ?? ""), "the last known server")
      assert.deepEqual(await pinned(page), ["EU", "Home"], "the pick stands on both boxes")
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
      await backToAuto(page).waitFor()
      for (const server of ["Amsterdam", "Paris"]) assert.equal(await busy(row(page, server)), false, `${server} takes a press`)
      await row(page, "Amsterdam").click()
      await until(() => presses("l-ams").length === 1, "a press of the manual row holds it again")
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

  test("17. a read that confirms the last known server keeps the line's focus, so Enter opens its menu", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      const slot = unread()
      slot.unknown()
      await lastKnown(page).waitFor()
      await line(page, "EU").focus()
      slot.confirm()
      await lastKnown(page).waitFor({ state: "detached" })
      assert.equal(await focused(line(page, "EU")), true, "the line keeps its focus")
      await page.keyboard.press("Enter")
      await backToAuto(page).waitFor()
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
        await until(async () => (await pinned(page)).length === 2, "the pick held")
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

  test("17. the footer's Switch for offers 1h, 4h and 24h and nothing else, 1h each time the menu opens with no manual pick and the pick's own length with one", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await switchFor(page).waitFor()
      assert.deepEqual(await switchFor(page).getByRole("radio").allInnerTexts(), ["1h", "4h", "24h"], "no Always: a manual pick is never for good")
      assert.equal(await chosenHold(page), "1h")
      assert.equal((await menu(page).locator("[data-slot=menu-footer]").innerText()).replace(/\s+/g, " ").trim(), "Switch for 1h 4h 24h", "no sentence beside the lengths")
      /* Its layout's height: the menu still zooms in as it opens. */
      const heights = await switchFor(page).getByRole("radio").evaluateAll((items) => items.map((i) => i.offsetHeight))
      assert.deepEqual(heights, [28, 28, 28], "the stock height of every segmented control")
      const [list, footer] = await Promise.all([menu(page).locator("[cmdk-list]").boundingBox(), switchFor(page).boundingBox()])
      assert.ok(list.y + list.height <= footer.y + 0.5, "under the list")
      await holdOf(page, "24h").click()
      await until(async () => (await chosenHold(page)) === "24h", "24h chosen")
      await holdOf(page, "4h").click()
      await until(async () => (await chosenHold(page)) === "4h", "4h chosen")
      await closeMenu(page)
      await line(page, "EU").click()
      await switchFor(page).waitFor()
      assert.equal(await chosenHold(page), "1h", "back to 1h as it opens again with no manual pick")
      await painted(page)
      assert.equal(anyPress().length, 0, "a length sends nothing")
      await holdOf(page, "4h").click()
      await row(page, "Paris").click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-par").length === 1, "Paris switched to")
      assert.deepEqual(pressedFor("l-par"), [14400])
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      await line(page, "EU").click()
      await backToAuto(page).waitFor()
      assert.equal(await chosenHold(page), "4h", "opened on a manual pick, the pick's own length")
      await until(async () => /^Paris\s*·\s*4h left\s*Back to Auto$/.test(await band(page).innerText()), "the pick, its 4h left and Back to Auto, with no Set to beside them")
      await holdOf(page, "24h").click()
      await setTo(page, "24h").waitFor()
      await holdOf(page, "4h").click()
      await setTo(page, "24h").waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. a 4h manual pick reads 4h left on its box and in the band, and Back to Auto keeps Switch for on 4h while the menu stays open, 1h when it opens again", async () => {
    owners()
    prefer("group", AURORA, "l-ams", 4)
    const { page, close } = await open("")
    try {
      await until(async () => (await manualLeft(page, "EU").count()) === 1 && (await manualLeft(page, "EU").innerText()).trim() === "4h left", "the box's line says what is left")
      assert.match(await line(page, "EU").innerText(), /^Amsterdam\s*\d+ ms\s*4h left$/, "the name, the typical ping alone, and what is left, so the name keeps its width")
      await line(page, "EU").click()
      await backToAuto(page).waitFor()
      assert.match(await band(page).innerText(), /^Amsterdam\s*·\s*4h left\s*Back to Auto$/)
      assert.equal(await chosenHold(page), "4h")
      await backToAuto(page).click()
      await until(async () => (await band(page).count()) === 0, "no band on Auto")
      assert.equal(await chosenHold(page), "4h", "the length the reader saw stays")
      await page.keyboard.press("Escape")
      await menu(page).waitFor({ state: "detached" })
      await line(page, "EU").click()
      await inUse(page).waitFor()
      assert.equal(await chosenHold(page), "1h", "opened anew on Auto, 1h")
    } finally {
      await close()
    }
  })

  for (const theme of ["light", "dark"]) {
    test(`17. in ${theme} a box's line takes the accent ground under the pointer, manual or not, as every ghost button does`, async () => {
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
          await until(async () => (await line(page, slot).evaluate((el) => getComputedStyle(el).backgroundColor)) === accent, `${slot}'s line on the accent`)
        }
      } finally {
        await close()
      }
    })
  }

  test("17. at 360 × 800 a manual menu of many servers stands whole inside the screen, its footer in it", async () => {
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
        await backToAuto(page).waitFor()
        await menu(page).evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)))
        const frame = await menu(page).locator("[data-slot=popover-content]").evaluate((el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom } })
        const ends = await switchFor(page).evaluate((el) => el.getBoundingClientRect().bottom)
        assert.ok(frame.top >= 0 && frame.bottom <= 800, `${slot}: the menu stands inside the screen, ${JSON.stringify(frame)}`)
        assert.ok(ends <= frame.bottom, `${slot}: Switch for inside the menu`)
        await page.keyboard.press("Escape")
        await menu(page).waitFor({ state: "detached" })
      }
    } finally {
      await close()
    }
  })

  test("17. a manual pick's band offers Back to Auto, and Set to once Switch for has another length, whose press starts the pick's hold again on the same server", async () => {
    owners()
    prefer("group", AURORA, "l-ams", 1)
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      await line(page, "EU").click()
      await backToAuto(page).waitFor()
      assert.match(await band(page).innerText(), /^Amsterdam\s*·\s*1h left\s*Back to Auto$/)
      assert.equal(await chosenHold(page), "1h")
      assert.equal(await busy(row(page, "Amsterdam")), false, "the manual row takes a press too")
      await holdOf(page, "4h").click()
      assert.equal(await setTo(page, "4h").getAttribute("title"), "Switch to Amsterdam for 4h (failover stays active)")
      await setTo(page, "4h").click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-ams").length === 1, "the press")
      assert.deepEqual(pressedFor("l-ams"), [14400])
      assert.equal(unpicks().length, 0, "nothing ended")
      await until(async () => Date.parse(daemon.groups().find((g) => g.id === AURORA).preferred?.endsAt ?? 0) > Date.now() + 3.9 * 3600e3, "the hold restarted for 4 hours")
      await line(page, "EU").click()
      await backToAuto(page).waitFor()
      await until(async () => /^Amsterdam\s*·\s*4h left\s*Back to Auto$/.test(await band(page).innerText()), "the band holds it for 4 hours")
    } finally {
      await close()
    }
  })

  test("17. All servers' footer ends in View servers under Switch for, past a thin border, and a press of the row in use holds it there", async () => {
    owners()
    const eu = daemon.slot("eu")
    daemon.set({ slots: new Map(daemon.slots().map((x) => [x.id, x.id === "eu" ? { ...eu, exit: { kind: "all" } } : x])) })
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      const way = menu(page).getByRole("link", { name: "View servers" })
      await way.waitFor()
      const [hold, link] = await Promise.all([switchFor(page).boundingBox(), way.boundingBox()])
      assert.ok(hold.y + hold.height <= link.y, "View servers under Switch for")
      assert.equal(await chosenHold(page), "1h")
      await inUse(page).click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => requests("POST", "api/built-ins/all/preferred/l-ams").length === 1, "the press")
      assert.deepEqual(requests("POST", "api/built-ins/all/preferred/l-ams").map((r) => JSON.parse(r.body)), [{ seconds: 3600 }])
    } finally {
      await close()
    }
  })

  test("17. on the page's clock a manual pick's band says what is left, 1d left, then 2h, 5m, and 1m left under a minute, heard in whole words, and its boxes say it in their line's name; nothing from the moment it ends", async () => {
    owners()
    const at = Date.now()
    /* The clock stops 5 s in, and the pick ends 15 s past the day from there, so the clock's half-minute ticks fall 10 to 20 s
     * either side of the end and only the end itself can take it. */
    const base = at + 5_000
    const left = 24 * 3600e3 + 15_000
    prefer("group", AURORA, "l-ams", (base + left - at) / 3600e3, at)
    const { page, close } = await open("", { clock: at })
    /** What EU's band says of the pick, as shown and as heard, or null with none. */
    const bandSays = async () => {
      await line(page, "EU").click()
      await head(page).waitFor()
      const time = band(page).locator("[aria-label^='ends ']")
      const said = (await time.count()) > 0 ? [await time.innerText(), await time.getAttribute("aria-label")] : null
      await closeMenu(page)
      return said
    }
    try {
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      await page.clock.pauseAt(base)
      assert.deepEqual(await bandSays(), ["1d left", "ends in 1 day"])
      assert.equal(await line(page, "EU").getAttribute("aria-label"), "Server of All Aurora: Amsterdam. Manual, ends in 1 day")
      for (const [forward, shows, spoken] of [[left - 2 * 3600e3, "2h", "2 hours"], [115 * 60_000, "5m", "5 minutes"], [295_000, "1m", "1 minute"]]) {
        await page.clock.fastForward(forward)
        assert.deepEqual(await bandSays(), [`${shows} left`, `ends in ${spoken}`], `in ${shows}`)
        assert.deepEqual(await Promise.all(["EU", "Home"].map((slot) => line(page, slot).getAttribute("aria-label"))), ["EU", "Home"].map(() => `Server of All Aurora: Amsterdam. Manual, ends in ${spoken}`), `the boxes at ${shows}`)
        assert.deepEqual(await Promise.all(["EU", "Home"].map((slot) => manualLeft(page, slot).innerText())), [`${shows} left`, `${shows} left`], `the boxes show ${shows} left`)
      }
      await page.clock.fastForward(6_000)
      await until(async () => (await pinned(page)).length === 0, "the pick to go at its end, not at the clock's next tick", 2_000)
      assert.equal(await bandSays(), null, "no pick in the band after the end")
      assert.match(await says(page, "EU").innerText(), /Amsterdam/, "the box still on the server until the daemon moves it")
    } finally {
      await close()
    }
  })

  test("17. while the owner's menu is open every line of the owner is lit, and no box moves", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await until(async () => (await pinned(page)).length === 2, "the pick held")
      const heights = () => Promise.all(["EU", "Home", "Lab"].map(async (slot) => (await tile(page, slot).boundingBox()).height))
      const before = await heights()
      await line(page, "EU").click()
      await head(page).waitFor()
      await page.mouse.move(0, 0)
      assert.deepEqual(await heights(), before, "no box changes height under the menu")
      const ground = (slot) => line(page, slot).evaluate((l) => getComputedStyle(l).backgroundColor)
      await until(async () => (await ground("Home")) === (await ground("EU")), "Home's line to take the open line's ground")
      assert.notEqual(await ground("Lab"), await ground("EU"), "Lab, on another owner, is not lit")
      await closeMenu(page)
      await page.mouse.move(0, 0)
      await until(async () => (await ground("Home")) === (await ground("Lab")), "closed, Home is no longer lit")
    } finally {
      await close()
    }
  })

  test("17. the menu's head is one line: the owner's name in the plain ink, then every route a press moves when it moves more than one, beside Ping and Stability", async () => {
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
      assert.deepEqual(await heads("EU"), { text: "All Aurora · Switches EU and Home", rows: 1, lines: 1, level: true, plain: true }, "two slots: what a press switches follows the owner's name, muted, on Ping's line")
      assert.deepEqual(await heads("Lab"), { text: "Aurora", rows: 1, lines: 1, level: true, plain: true }, "a source with one slot: its name alone")
      daemon.changeSlot("home", { exit: { kind: "source", source: "aurora" } })
      await until(async () => (await heads("EU")).text === "All Aurora", "one slot on the group: its name alone")
      await line(page, "EU").click()
      await head(page).waitFor()
      assert.doesNotMatch(await menu(page).innerText(), /Pick|for now|Manual|Pinned|Switches/, "nothing in the menu speaks of a manual pick before one, nor of what one route's press switches")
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
        await page.locator("[data-slot=switch-line]").first().click()
        await head(page).waitFor()
        const laid = await head(page).evaluate((h) => {
          const who = h.firstElementChild.firstElementChild
          const [ping] = [...h.querySelectorAll("span")].filter((e) => e.textContent === "Ping")
          const [w, p] = [who.getBoundingClientRect(), ping.getBoundingClientRect()]
          const lines = Math.round(w.height / parseFloat(getComputedStyle(who).lineHeight))
          return { whole: who.scrollWidth <= who.clientWidth && h.scrollWidth <= h.clientWidth, clear: p.left >= w.right - 0.5, inside: w.right <= h.getBoundingClientRect().right + 0.5, lines }
        })
        assert.deepEqual({ ...laid, lines: laid.lines > 1 }, { whole: true, clear: true, inside: true, lines: five }, five ? "five slots wrap beside the columns' heads" : "one slot on one line")
        if (five) assert.equal(await head(page).locator(":scope > span > span").first().textContent(), "All Aurora · Switches Living room, Office upstairs, Kids tablet, Travel router and Home")
      } finally {
        await close()
      }
    }
  })

  test("17. a pool with servers and none up is Offline with how many are online, on its box and in its band, and its line still opens it; an empty one is No servers with the way to its page", async () => {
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
      assert.equal(await line(empty.page, "EU").count(), 0, "an empty pool has no line to open")
      assert.doesNotMatch(await eu.innerText(), /online/)
    } finally {
      await empty.close()
    }
  })
})
