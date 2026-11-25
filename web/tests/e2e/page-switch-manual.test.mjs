// The page end to end against the fake daemon: a held pick, its words on the board, its chip and its Clear.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { servePage, auroraWithDown, board, daemon, dot, open, tile, until } from "./page-harness.mjs"
import {
  anyPress, AURORA, busy, failedToast, hold, line, menu, owners, painted, presses, row, settled,
} from "./switch-harness.mjs"

servePage()

describe("a held pick of a group's or a source's server", () => {
  /** A held pick's words as a box shows them. */
  const words = (page, slot) => tile(page, slot).getByText("Manual override", { exact: true })
  /** The owner's pick of `server`, ending `hours` from `at`, as the daemon holds it; the view names it while a slot is on it. */
  const prefer = (kind, id, server, hours = 24, at = Date.now()) => {
    const store = kind === "group" ? daemon.groups().find((g) => g.id === id) : daemon.source(id)
    daemon.changeOwner(kind, id, { preferred: server && { server, endsAt: new Date(at + hours * 3600e3).toISOString() }, ...(kind === "group" && { order: store.order }) })
  }
  /** Which boxes say the pick, of every box on the board. */
  const saying = async (page) => {
    const said = []
    for (const slot of ["EU", "Home", "Lab", "Office", "Kids"]) if (await words(page, slot).isVisible()) said.push(slot)
    return said
  }
  const head = (page) => menu(page).locator("[cmdk-group-heading]")
  const clearButton = (page) => menu(page).getByRole("button", { name: /^Clear manual override on / })
  /** The picked row's foot, the line under it that holds the pick's chip. */
  const foot = (page) => menu(page).locator("[data-slot=option-foot]")
  /** The pick's chip, its word, and the one card the word opens. */
  const chip = (page) => menu(page).getByRole("group", { name: "Manual", exact: true })
  const chipWord = (page) => chip(page).getByRole("button", { name: /^Manual override\. Auto-resets / })
  const chipCard = (page) => page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Auto-resets" })
  /** What the chip's card says, name and value. */
  const cardSays = (page) => chipCard(page).locator("[data-slot=row] > span").allInnerTexts()
  const unpicks = () => daemon.log().filter((r) => r.method === "DELETE" && r.path.includes("/preferred/"))

  test("17. a held pick says Manual override under the server on every box of its owner on that server, heard the same, and on no other box", async () => {
    owners()
    const lab = daemon.slot("lab")
    daemon.set({ slots: new Map(daemon.slots().map((x) => [x.id, x.id === "lab" ? { ...lab, server: "l-ams", appliedServer: "l-ams", runtime: { ...lab.runtime, applied: { kind: "up", server: "l-ams" } } } : x])) })
    const { page, close } = await open("")
    try {
      await line(page, "EU").waitFor()
      assert.deepEqual(await saying(page), [], "no pick, no words")
      assert.doesNotMatch(await board(page).innerText(), /Manual|Pick|for now/, "nothing on the board speaks of picking before a pick")
      prefer("group", AURORA, "l-ams")
      await words(page, "EU").waitFor()
      assert.deepEqual(await saying(page), ["EU", "Home"], "the group's boxes, not Lab, on the same server by its source")
      assert.equal(await words(page, "EU").innerText(), "Manual override", "a day-long pick just made, with no time")
      assert.match(await tile(page, "EU").ariaSnapshot(), /Manual override/, "heard as a sentence")
      assert.doesNotMatch(await tile(page, "EU").ariaSnapshot(), /Manual ·/, "heard in words, not its mark")
      const name = await line(page, "EU").getByText("Amsterdam").boundingBox()
      const said = await words(page, "EU").evaluate((w) => { const r = document.createRange(); r.selectNodeContents(w); const b = r.getBoundingClientRect(); return { x: b.left, y: b.top } })
      assert.ok(said.y >= name.y + name.height - 0.5 && Math.abs(said.x - name.x) <= 0.5, `on its own line under the server, from the name's first letter: ${JSON.stringify([name, said])}`)
      prefer("group", AURORA, null)
      prefer("source", "aurora", "l-ams")
      await words(page, "Lab").waitFor()
      assert.deepEqual(await saying(page), ["Lab"], "a source's pick on its own box alone")
    } finally {
      await close()
    }
  })

  test("17. at 1280 and 390 px, a click on a box's Manual override opens its menu as a click on the server line does, 4 px under the line; the words are no stop of their own, and the pointer on them lights the line's ground", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    for (const width of [1280, 390]) {
      const { page, close } = await open("", { width })
      /** The line's ground once its colour has stopped moving. */
      const ground = async () => {
        await page.waitForTimeout(300)
        return line(page, "EU").evaluate((b) => getComputedStyle(b).backgroundColor)
      }
      try {
        await words(page, "EU").waitFor()
        const said = await words(page, "EU").evaluate((w) => {
          const r = w.parentElement.getBoundingClientRect()
          const stops = "a[href], button, input, select, textarea, [tabindex]"
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, stop: w.parentElement.matches(stops) || w.parentElement.querySelector(stops) !== null }
        })
        assert.equal(said.stop, false, `at ${width} px the words are no stop and hold none`)
        await page.mouse.click(said.x, said.y)
        await until(() => menu(page).count(), `at ${width} px a click on the words to open the menu`, 2_000)
        await head(page).waitFor()
        await until(() => menu(page).evaluate((el) => el.getAnimations({ subtree: true }).length === 0), "the menu to settle")
        assert.equal(await line(page, "EU").getAttribute("aria-expanded"), "true", "EU's own menu")
        const [server, opened] = await Promise.all([line(page, "EU").boundingBox(), menu(page).locator("[data-slot=popover-content]").boundingBox()])
        assert.ok(Math.abs(opened.y - (server.y + server.height) - 4) <= 0.5, `at ${width} px 4 px under the server line, over the words' room: ${JSON.stringify([server, opened])}`)
        await page.keyboard.press("Escape")
        await menu(page).waitFor({ state: "detached" })
        await page.mouse.move(0, 0)
        const rest = await ground()
        await line(page, "EU").hover()
        const lit = await ground()
        assert.notEqual(lit, rest, `at ${width} px the pointer on the line lights its ground`)
        await page.mouse.move(0, 0)
        assert.equal(await ground(), rest)
        await page.mouse.move(said.x, said.y)
        assert.equal(await ground(), lit, `at ${width} px the pointer on the words lights the line's ground as on the line`)
      } finally {
        await close()
      }
    }
  })

  test("17. a pass puts the words on each box once it has landed: none while Switching to, then one box landed and one landing", async () => {
    owners()
    daemon.set({ holdPreferLanding: true })
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await row(page, "Paris").click()
      await menu(page).waitFor({ state: "detached" })
      for (const slot of ["EU", "Home"]) await tile(page, slot).getByRole("button", { name: "Switching to Paris" }).waitFor()
      await until(() => presses("l-par").some((r) => r.status === 200), "the press answered")
      assert.deepEqual(await saying(page), [], "none while every box lands")
      daemon.readback("eu")
      await words(page, "EU").waitFor()
      assert.deepEqual(await saying(page), ["EU"], "the landed box alone")
      daemon.readback("home")
      await words(page, "Home").waitFor()
      assert.deepEqual(await saying(page), ["EU", "Home"])
      await line(page, "EU").click()
      assert.equal(await busy(row(page, "Paris")), true, "the row the slots moved to takes no press")
      await row(page, "Paris").click({ force: true })
      await page.waitForTimeout(300)
      assert.equal(presses("l-par").length, 1, "the press that moved them, and no other")
    } finally {
      await close()
    }
  })

  test("17. on a phone a box on the picked server keeps its words' room, unseen, while its owner's press is out, so no box moves at a press, a failure or a landing on the pick, and one on a server that holds no pick gives it up as it lands", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    daemon.set({ holdPreferLanding: true })
    const { page, close } = await open("", { width: 390 })
    /** The heights of EU and Home, and where Lab under them starts. */
    const laid = async () => [...await Promise.all(["EU", "Home"].map(async (slot) => (await tile(page, slot).boundingBox()).height)), (await tile(page, "Lab").boundingBox()).y]
    const press = async (server) => {
      await line(page, "EU").click()
      await row(page, server).click()
      for (const slot of ["EU", "Home"]) await tile(page, slot).getByRole("button", { name: `Switching to ${server}` }).waitFor()
    }
    try {
      await words(page, "Home").waitFor()
      const held = await laid()
      daemon.set({ preferVerdict: "failed" })
      const release = await hold(page)
      await press("Paris")
      assert.deepEqual(await saying(page), [], "the words unseen while the press is out")
      assert.deepEqual(await laid(), held, "no box moves at the press")
      release()
      await failedToast(page, "Paris").waitFor()
      for (const slot of ["EU", "Home"]) await words(page, slot).waitFor()
      assert.deepEqual(await laid(), held, "nor at the failure")

      daemon.set({ preferVerdict: "succeeded" })
      await settled(page)
      await press("Paris")
      await until(() => presses("l-par").some((r) => r.status === 200), "Paris answered")
      await painted(page)
      assert.deepEqual(await laid(), held, "nor once it is answered")
      daemon.readback("eu")
      await words(page, "EU").waitFor()
      assert.deepEqual(await laid(), held, "nor as one box lands on the pick")
      daemon.readback("home")
      await words(page, "Home").waitFor()
      assert.deepEqual(await laid(), held, "nor as the other does")

      await settled(page)
      await press("Frankfurt")
      await until(() => presses("l-fra").some((r) => r.status === 200), "Frankfurt answered")
      await painted(page)
      assert.deepEqual(await laid(), held, "a press of the first server keeps the room while it is out")
      daemon.readback("eu")
      daemon.readback("home")
      for (const slot of ["EU", "Home"]) await line(page, slot).getByText("Frankfurt").waitFor()
      await painted(page)
      const [eu, home, lab] = await laid()
      assert.deepEqual([held[0] - eu, held[1] - home, held[2] - lab], [16, 16, 32], "landed on a server that holds no pick, each box gives up its 16 px once")
      assert.deepEqual(await saying(page), [], "and says nothing")
    } finally {
      await close()
    }
  })

  test("17. the words go after a failover off the picked server", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await words(page, "Home").waitFor()
      for (const id of ["eu", "home"]) daemon.changeSlot(id, { server: "l-fra", appliedServer: "l-fra", runtime: { ...daemon.slot(id).runtime, applied: { kind: "up", server: "l-fra" } } })
      await line(page, "Home").getByText("Frankfurt").waitFor()
      assert.deepEqual(await saying(page), [], "a failover ends it")
    } finally {
      await close()
    }
  })

  test("17. a box no pass vouches for keeps its server line with the name muted, its chevron, its Manual words and its menu's Clear, and says Last active server", async () => {
    owners()
    daemon.set({ catalogue: auroraWithDown("l-ams") })
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await words(page, "EU").waitFor()
      for (const id of ["eu", "home"]) daemon.changeSlot(id, { appliedServer: null, runtime: { ...daemon.slot(id).runtime, phase: "unknown", applied: { kind: "down", reason: "unselected" } } })
      const known = tile(page, "EU").getByRole("button", { name: /^Last active server of .+: Amsterdam$/ })
      await known.waitFor()
      assert.deepEqual(await saying(page), ["EU", "Home"], "the pick stands on both boxes")
      assert.equal(await tile(page, "EU").getByRole("status").count(), 0, "nothing waits or spins")
      assert.equal(await known.getByText("Amsterdam").evaluate((el) => el.closest(".text-muted-foreground") !== null), true, "the name in the muted ink")
      await dot(tile(page, "EU"), "Serving · Offline · Not responding").waitFor()
      await known.hover()
      await page.locator("[data-radix-popper-content-wrapper]").getByText("Last active server", { exact: true }).waitFor()
      await page.mouse.move(0, 0)
      await known.click()
      await row(page, "Paris").waitFor()
      await page.waitForTimeout(400)
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").getByText("Last active server", { exact: true }).isVisible(), false, "the line's card never stands over its menu")
      assert.equal(await busy(row(page, "Amsterdam")), true, "the row the boxes draw takes no press")
      await clearButton(page).waitFor()
      assert.equal(await busy(row(page, "Paris")), false, "another server takes a press")
      await row(page, "Amsterdam").click({ force: true })
      await page.waitForTimeout(300)
      assert.equal(presses("l-ams").length, 0, "no second pick of the server the boxes draw")
      await page.keyboard.press("Escape")
      await page.goto(daemon.url + `groups/${AURORA}`)
      await page.getByRole("button", { name: /^Delete / }).first().click()
      await dot(page.getByRole("alertdialog").getByRole("region", { name: "Used by" }), "Serving · Offline · Not responding").first().waitFor()
    } finally {
      await close()
    }
  })

  /** EU's slot as the daemon holds it, and a pass that reads nothing of it, which leaves its line on the last known server. */
  const unread = () => {
    const read = daemon.slot("eu")
    return { unknown: () => daemon.changeSlot("eu", { appliedServer: null, runtime: { ...read.runtime, phase: "unknown", applied: { kind: "down", reason: "unselected" } } }), confirm: () => daemon.changeSlot("eu", { appliedServer: read.appliedServer, runtime: read.runtime }) }
  }
  const lastKnown = (page) => tile(page, "EU").getByRole("button", { name: /^Last active server of .+: Amsterdam$/ })
  const lastKnownCard = (page) => page.locator("[data-radix-popper-content-wrapper]").getByText("Last active server", { exact: true })

  test("17. a read that confirms the last known server keeps the line's focus, so Enter opens its menu", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await words(page, "EU").waitFor()
      const slot = unread()
      slot.unknown()
      await lastKnown(page).focus()
      slot.confirm()
      await line(page, "EU").waitFor()
      assert.equal(await line(page, "EU").evaluate((el) => el === document.activeElement), true, "the line keeps its focus")
      await page.keyboard.press("Enter")
      await clearButton(page).waitFor()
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
        await words(page, "EU").waitFor()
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

  test("17. at 1280 and 390 px, on a last known server the pointer resting on a box's Manual override opens no card, and a click or a tap there opens the box's menu; the line's card opens from the line and stands clear of the words", async () => {
    for (const width of [1280, 390]) {
      owners()
      prefer("group", AURORA, "l-ams")
      const { page, close } = await open("", { width, touch: true })
      try {
        await words(page, "EU").waitFor()
        unread().unknown()
        await lastKnown(page).waitFor()
        const { letters, strip } = await words(page, "EU").evaluate((w) => {
          const box = (r) => ({ x: r.left, y: r.top, width: r.width, height: r.height })
          return { letters: box(w.getBoundingClientRect()), strip: box(w.parentElement.getBoundingClientRect()) }
        })
        const at = { x: letters.x + letters.width / 2, y: letters.y + letters.height / 2 }
        for (const press of ["click", "tap"]) {
          await page.mouse.move(at.x, at.y)
          await page.waitForTimeout(HOVER_SETTLES_MS)
          assert.equal(await lastKnownCard(page).isVisible(), false, `at ${width} px the pointer resting on the words opens no card`)
          if (press === "click") await page.mouse.click(at.x, at.y)
          else await page.touchscreen.tap(at.x, at.y)
          await until(() => menu(page).count(), `at ${width} px a ${press} on the words to open the menu`, 2_000)
          assert.equal(await lastKnown(page).getAttribute("aria-expanded"), "true", "EU's own menu")
          await page.keyboard.press("Escape")
          await menu(page).waitFor({ state: "detached" })
        }
        await page.mouse.move(0, 0)
        await lastKnown(page).hover()
        await lastKnownCard(page).waitFor()
        const card = await page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Last active server" }).locator("[data-side]").first().boundingBox()
        assert.ok(card.y >= strip.y + strip.height, `at ${width} px the line's card stands clear of the words: ${JSON.stringify({ card, strip })}`)
        await page.mouse.move(at.x, at.y)
        await page.mouse.click(at.x, at.y)
        await until(() => menu(page).count(), `at ${width} px a click on the words, the line's card open a moment before, to open the menu`, 2_000)
      } finally {
        await close()
      }
    }
  })

  test("17. on the page's clock a held pick's boxes say Manual override throughout, and its chip's card says when it wears off, in 1d, then 2h, 5m, and 1m under a minute, heard in whole words, each in one ink throughout, and nothing from the moment it ends", async () => {
    owners()
    const at = Date.now()
    /* The clock stops 5 s in, and the pick ends 15 s past the day from there, so the clock's half-minute ticks fall 10 to 20 s
     * either side of the end and only the end itself can take the words. */
    const base = at + 5_000
    const left = 24 * 3600e3 + 15_000
    prefer("group", AURORA, "l-ams", (base + left - at) / 3600e3, at)
    const { page, close } = await open("", { clock: at })
    /** The colour of the element that holds an element's words, however deep. */
    const inkOf = (el) => {
      let at = el
      while (at.firstElementChild) at = at.firstElementChild
      return getComputedStyle(at).color
    }
    /** What EU's menu says of the pick: its card's name and value, opened by the keyboard, and how the chip's word is heard; and
     * the ink of the card's time. */
    const menuSays = async () => {
      await line(page, "EU").click()
      await head(page).waitFor()
      let said = null
      if ((await chip(page).count()) > 0) {
        const heard = await chipWord(page).getAttribute("aria-label")
        await chipWord(page).focus()
        await chipCard(page).waitFor()
        const ink = await chipCard(page).locator("[data-slot=row] > span").last().evaluate(inkOf)
        said = { words: [...await cardSays(page), heard], ink }
        await page.keyboard.press("Escape")
        await chipCard(page).waitFor({ state: "detached" })
      }
      await page.keyboard.press("Escape")
      await menu(page).waitFor({ state: "detached" })
      return said
    }
    const boxes = async () => [await words(page, "EU").innerText(), await words(page, "Home").innerText()]
    const inks = () => Promise.all(["EU", "Home"].map((slot) => words(page, slot).evaluate(inkOf)))
    try {
      await words(page, "EU").waitFor()
      await page.clock.pauseAt(base)
      assert.deepEqual(await boxes(), ["Manual override", "Manual override"])
      const boxInk = await inks()
      const first = await menuSays()
      assert.deepEqual(first.words, ["Auto-resets", "in 1d", "Manual override. Auto-resets in 1 day"], "the card says the time, the word is heard with it")
      for (const [forward, shows, spoken] of [[left - 2 * 3600e3, "2h", "2 hours"], [115 * 60_000, "5m", "5 minutes"], [295_000, "1m", "1 minute"]]) {
        await page.clock.fastForward(forward)
        const said = await menuSays()
        assert.deepEqual(said.words, ["Auto-resets", `in ${shows}`, `Manual override. Auto-resets in ${spoken}`], `in ${shows}`)
        assert.equal(said.ink, first.ink, `the card's time has no ink of its own at ${shows}`)
        assert.deepEqual(await boxes(), ["Manual override", "Manual override"], `the boxes say no time at ${shows}`)
        assert.deepEqual(await inks(), boxInk, `the boxes' words have no ink of their own at ${shows}`)
      }
      await page.clock.fastForward(6_000)
      await until(async () => (await saying(page)).length === 0, "the words to go at the pick's end, not at the clock's next tick", 2_000)
      assert.equal(await menuSays(), null, "no chip after the end")
      assert.match(await line(page, "EU").innerText(), /Amsterdam/, "the box still on the server until the daemon moves it")
    } finally {
      await close()
    }
  })

  test("17. while the owner's menu is open every line of the owner is lit and its words keep their room unseen, so no box moves", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      await words(page, "Home").waitFor()
      const heights = () => Promise.all(["EU", "Home", "Lab"].map(async (slot) => (await tile(page, slot).boundingBox()).height))
      const before = await heights()
      await line(page, "EU").click()
      await head(page).waitFor()
      await page.mouse.move(0, 0)
      assert.deepEqual(await heights(), before, "no box changes height under the menu")
      for (const slot of ["EU", "Home"]) assert.equal(await words(page, slot).evaluate((w) => getComputedStyle(w).visibility), "hidden", `${slot}'s words unseen`)
      const ground = (slot) => line(page, slot).evaluate((l) => getComputedStyle(l).backgroundColor)
      await until(async () => (await ground("Home")) === (await ground("EU")), "Home's line to take the open line's ground")
      assert.notEqual(await ground("Lab"), await ground("EU"), "Lab, on another owner, is not lit")
      await page.keyboard.press("Escape")
      await menu(page).waitFor({ state: "detached" })
      await words(page, "Home").waitFor()
      await page.mouse.move(0, 0)
      await until(async () => (await ground("Home")) === (await ground("Lab")), "closed, Home is no longer lit")
    } finally {
      await close()
    }
  })

  test("17. the menu's head is one line: the owner's name in the plain ink, then the slots a pick moves when two or more follow it, beside Ping and Stability", async () => {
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
      await page.keyboard.press("Escape")
      await menu(page).waitFor({ state: "detached" })
      return laid
    }
    try {
      assert.deepEqual(await heads("EU"), { text: "All Aurora · EU and Home", rows: 1, lines: 1, level: true, plain: true }, "two slots: their names follow the owner's, muted, on Ping's line")
      assert.deepEqual(await heads("Lab"), { text: "Aurora", rows: 1, lines: 1, level: true, plain: true }, "a source with one slot: its name alone")
      daemon.changeSlot("home", { exit: { kind: "source", source: "aurora" } })
      await until(async () => (await heads("EU")).text === "All Aurora", "one slot on the group: its name alone")
      await line(page, "EU").click()
      await head(page).waitFor()
      assert.doesNotMatch(await menu(page).innerText(), /Pick|for now|Manual/, "nothing in the menu speaks of picking before a pick")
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
        await page.getByRole("button", { name: /^Server of / }).first().click()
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

  test("17. while a pick holds its row's foot is one chip under the name, named Manual, the word Manual and its ×, which is Clear: it drops the pick and moves no slot, its spinner in the ×'s place while it is out, and the menu stays open", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const endsAt = daemon.groups().find((g) => g.id === AURORA).preferred.endsAt
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      const ams = row(page, "Amsterdam")
      await chip(page).waitFor()
      assert.match(await foot(page).evaluate((f) => f.previousElementSibling.textContent), /^Amsterdam/, "on the picked row's foot")
      assert.equal(await foot(page).innerText(), "Manual", "the chip's word and nothing else: no sentence, no time, no Clear")
      assert.equal(await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => e.checkVisibility({ visibilityProperty: true }) && [...e.childNodes].some((n) => n.nodeType === 3 && /Manual/.test(n.textContent))).length), 1, "Manual said once on screen, the boxes' words unseen under the menu")
      const [name, word] = await Promise.all([ams.locator("[data-slot=option-name]").boundingBox(), chipWord(page).boundingBox()])
      assert.ok(word.y >= name.y + name.height && word.x >= name.x - 0.5 && word.x <= name.x + 12, `under the name, from its column: ${JSON.stringify([name, word])}`)
      assert.equal(await chipWord(page).getAttribute("aria-label"), "Manual override. Auto-resets in 1 day", "the word heard with its card")
      assert.equal(await clearButton(page).getAttribute("aria-label"), "Clear manual override on Amsterdam")
      assert.equal(await clearButton(page).innerText(), "", "the × alone")
      assert.equal(await clearButton(page).locator("svg.lucide-x").count(), 1)
      assert.doesNotMatch(await menu(page).innerText(), /Pick|for now|Clear/, "the menu names no pick and says no Clear")
      let release
      const released = new Promise((r) => { release = r })
      await page.route((url) => url.pathname.includes("/preferred/"), async (route) => { await released; await route.continue().catch(() => {}) }, { times: 1 })
      await clearButton(page).click()
      await until(async () => (await clearButton(page).getAttribute("aria-busy")) === "true", "Clear's spinner")
      assert.equal(await clearButton(page).locator("svg.lucide-x").count(), 0, "the spinner in the ×'s place")
      for (const other of ["Frankfurt", "Paris"]) assert.equal(await busy(row(page, other)), true, `${other} waits`)
      assert.equal(await ams.evaluate((o) => getComputedStyle(o).opacity), "1", "the picked row stands at full strength")
      release()
      await foot(page).waitFor({ state: "detached" })
      assert.deepEqual(unpicks().map((r) => r.path + r.search), [`/proxy/api/groups/${AURORA}/preferred/l-ams?endsAt=${encodeURIComponent(endsAt)}`], "one DELETE with the view's endsAt")
      assert.equal(anyPress().length, 0, "no press")
      assert.equal(await menu(page).isVisible(), true, "the menu stays open")
      assert.equal(await clearButton(page).count(), 0, "the row is a plain row in use")
      assert.equal(await busy(ams), true, "and still takes no press")
      await page.keyboard.press("Escape")
      for (const slot of ["EU", "Home"]) assert.match(await line(page, slot).innerText(), /Amsterdam/, `${slot} stays on the server`)
      assert.deepEqual(await saying(page), [], "no box says Manual once it is cleared")
    } finally {
      await close()
    }
  })

  test("17. Clear is its own stop: Tab from the search reaches it, and Enter, Space and a click on it clear the pick and never pick the highlighted row", async () => {
    for (const how of ["Enter", "Space", "click"]) {
      owners()
      prefer("group", AURORA, "l-ams")
      const before = daemon.log().length
      const { page, close } = await open("")
      try {
        await line(page, "EU").click()
        await clearButton(page).waitFor()
        await page.keyboard.press("ArrowDown")
        assert.equal(await menu(page).locator("[cmdk-item][data-selected=true]").count(), 1, "a row is highlighted")
        if (how === "click") await clearButton(page).click()
        else {
          await menu(page).getByRole("combobox").focus()
          for (let i = 0; i < 4 && !(await clearButton(page).evaluate((b) => b === document.activeElement)); i++) await page.keyboard.press("Tab")
          assert.equal(await clearButton(page).evaluate((b) => b === document.activeElement), true, "Tab reaches Clear")
          await page.keyboard.press(how === "Space" ? " " : "Enter")
        }
        await foot(page).waitFor({ state: "detached" })
        await page.waitForTimeout(300)
        const sent = daemon.log().slice(before).filter((r) => r.path.includes("/preferred/"))
        assert.deepEqual(sent.map((r) => r.method), ["DELETE"], `${how}: one DELETE and no press`)
        assert.equal(await menu(page).isVisible(), true, `${how}: the menu stays open`)
      } finally {
        await close()
      }
    }
  })

  test("17. Clear is the one thing that looks chosen: with the focus or the pointer on it, or its answer out, no row is highlighted, and an arrow gives the list its highlight back", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const before = daemon.log().length
    const { page, close } = await open("")
    try {
      const lit = () => menu(page).locator("[cmdk-item][data-selected=true]")
      const focused = (l) => l.evaluate((e) => e === document.activeElement)
      await line(page, "EU").click()
      await clearButton(page).waitFor()
      assert.equal(await lit().count(), 1, "the menu opens with its first pickable row highlighted, as every list on the page does")
      await menu(page).getByRole("combobox").focus()
      for (let i = 0; i < 4 && !(await focused(clearButton(page))); i++) await page.keyboard.press("Tab")
      assert.equal(await focused(clearButton(page)), true, "Tab reaches Clear")
      assert.equal(await lit().count(), 0, "Tab to Clear leaves no row highlighted")
      await page.keyboard.press("ArrowDown")
      assert.equal(await lit().count(), 1, "an arrow brings the highlight back")
      const nearest = await foot(page).evaluate((f) => [...f.closest("[cmdk-list]").querySelectorAll("[cmdk-item]:not([aria-disabled=true])")]
        .find((r) => f.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING).getAttribute("data-value"))
      assert.equal(await lit().getAttribute("data-value"), nearest, "on the nearest row below Clear")
      assert.equal(await focused(menu(page).getByRole("combobox")), true, "with the focus back in the search")
      await clearButton(page).hover()
      assert.equal(await lit().count(), 0, "the pointer on Clear leaves no row highlighted")
      await row(page, "Paris").hover()
      assert.equal(await lit().count(), 1, "the pointer on a row highlights it")
      for (let i = 0; i < 4 && !(await focused(clearButton(page))); i++) await page.keyboard.press("Tab")
      const release = await hold(page)
      await page.keyboard.press("Enter")
      await until(async () => (await clearButton(page).getAttribute("aria-busy")) === "true", "Clear's spinner")
      await row(page, "Paris").hover({ force: true })
      await page.keyboard.press("ArrowDown")
      assert.equal(await lit().count(), 0, "while the answer is out no row takes the highlight")
      release()
      await foot(page).waitFor({ state: "detached" })
      await page.waitForTimeout(300)
      const sent = daemon.log().slice(before).filter((r) => r.path.includes("/preferred/"))
      assert.deepEqual(sent.map((r) => r.method), ["DELETE"], "Enter on Clear clears and picks nothing")
    } finally {
      await close()
    }
  })

  test("17. Home, End and Ctrl+N, J, P and K on Clear give the keys back to the search and highlight the row they reach from Clear", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("")
    try {
      const focused = (l) => l.evaluate((e) => e === document.activeElement)
      const search = menu(page).getByRole("combobox")
      await line(page, "EU").click()
      await clearButton(page).waitFor()
      /* Amsterdam, which the slots are on, takes no press, so Frankfurt is first and above Clear, and Paris last and below it. */
      for (const [key, reached] of [["Home", "server:l-fra"], ["End", "server:l-par"], ["Control+n", "server:l-par"], ["Control+j", "server:l-par"], ["Control+p", "server:l-fra"], ["Control+k", "server:l-fra"]]) {
        await search.focus()
        for (let i = 0; i < 4 && !(await focused(clearButton(page))); i++) await page.keyboard.press("Tab")
        assert.equal(await focused(clearButton(page)), true, `${key}: Tab reaches Clear`)
        await page.keyboard.press(key)
        assert.equal(await focused(search), true, `${key}: the keys are back in the search`)
        assert.equal(await menu(page).locator("[cmdk-item][data-selected=true]").getAttribute("data-value"), reached, `${key}: the row it reaches from Clear is highlighted`)
      }
      assert.equal(unpicks().length + anyPress().length, 0, "no press and no Clear")
    } finally {
      await close()
    }
  })

  test("17. a held pick beside a failed Test keeps its chip, and its Clear one press away", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    daemon.set({ preferVerdict: "failed" })
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await row(page, "Paris").click()
      await failedToast(page, "Paris").waitFor()
      await settled(page)
      await line(page, "EU").click()
      await row(page, "Paris").getByText("No response", { exact: true }).waitFor()
      await chipWord(page).waitFor()
      assert.equal(await busy(clearButton(page)), false, "Clear is one press away again")
      assert.equal(unpicks().length, 0)
    } finally {
      await close()
    }
  })

  test("17. on a phone the chip's word and its × each have a target 44 px tall, wholly below the row's first line and in the foot, meeting at the chip's divider, the ×'s 45 px wide, so a tap a little off the word opens its card and clears nothing", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    const { page, close } = await open("", { width: 390, touch: true })
    try {
      await line(page, "EU").tap()
      await clearButton(page).waitFor()
      await until(() => menu(page).evaluate((el) => el.getAnimations({ subtree: true }).length === 0), "the menu to settle")
      /** The pixels a press lands on `b` in, counted from its middle up and down, and left and right. */
      const target = (b) => b.evaluate((b) => {
        const r = b.getBoundingClientRect()
        const [x, y] = [Math.floor(r.left + r.width / 2), Math.floor(r.top + r.height / 2)]
        const at = (px, py) => b.contains(document.elementFromPoint(px, py))
        let [top, bottom, left, right] = [y, y, x, x]
        while (at(x, top - 1)) top--
        while (at(x, bottom + 1)) bottom++
        while (at(left - 1, y)) left--
        while (at(right + 1, y)) right++
        bottom++
        right++
        const foot = b.closest("[data-slot=option-foot]").getBoundingClientRect()
        const option = b.closest("[data-slot=option-foot]").previousElementSibling
        const cells = option.querySelector("[data-slot=bars]").parentElement.parentElement.getBoundingClientRect()
        const name = option.querySelector("[data-slot=option-name]").parentElement.getBoundingClientRect()
        return { top, bottom, left, right, tall: bottom - top, wide: right - left, under: top >= Math.max(cells.bottom, name.bottom) - 0.5, inFoot: top >= foot.top - 0.5 && bottom <= foot.bottom + 0.5 }
      })
      const [word, x] = [await target(chipWord(page)), await target(clearButton(page))]
      assert.deepEqual([word.tall, word.under, word.inFoot], [44, true, true], `the word's target: ${JSON.stringify(word)}`)
      /* The × stands where the word's width puts it, between pixels, and a press finds it on every pixel it touches. */
      assert.deepEqual([x.tall, x.wide >= 45 && x.wide <= 46, x.under, x.inFoot], [44, true, true, true], `the ×'s target: ${JSON.stringify(x)}`)
      assert.equal(word.right, x.left, "the two meet at the chip's divider")
      const box = await chipWord(page).boundingBox()
      await page.touchscreen.tap(word.right - 2, box.y - 6)
      await chipCard(page).waitFor()
      await page.waitForTimeout(300)
      assert.equal(unpicks().length, 0, "a tap a little off the word, toward the × and above it, opens the card and clears nothing")
      const stats = row(page, "Amsterdam").locator("[data-slot=bars]")
      await stats.tap()
      await page.waitForTimeout(300)
      assert.equal(unpicks().length, 0, "a tap on Stability sends nothing")
    } finally {
      await close()
    }
  })

  test("17. the chip's word opens its one card, Auto-resets · in 1d, on hover and on keyboard focus, and on a phone on a tap, which a second tap undoes; a tap or a click on the word clears nothing and picks nothing", async () => {
    owners()
    prefer("group", AURORA, "l-ams")
    let { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await chipWord(page).hover()
      await chipCard(page).waitFor()
      assert.deepEqual(await cardSays(page), ["Auto-resets", "in 1d"], "the card by hover")
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Manual" }).count(), 1, "no card says Manual but the menu that holds the chip")
      await page.mouse.move(0, 0)
      await chipCard(page).waitFor({ state: "detached" })
      await menu(page).getByRole("combobox").focus()
      for (let i = 0; i < 4 && !(await chipWord(page).evaluate((b) => b === document.activeElement)); i++) await page.keyboard.press("Tab")
      assert.equal(await chipWord(page).evaluate((b) => b === document.activeElement), true, "Tab from the search reaches the word")
      await chipCard(page).waitFor()
      assert.deepEqual(await cardSays(page), ["Auto-resets", "in 1d"], "the card by focus")
      await page.keyboard.press("Tab")
      assert.equal(await clearButton(page).evaluate((b) => b === document.activeElement), true, "then the ×")
      await chipCard(page).waitFor({ state: "detached" })
      await chipWord(page).click()
      await chipCard(page).waitFor()
      await page.waitForTimeout(300)
      assert.equal(unpicks().length + anyPress().length, 0, "a click on the word clears nothing and picks nothing")
      await close()
      ;({ page, close } = await open("", { width: 390, touch: true }))
      await line(page, "EU").tap()
      await chipWord(page).tap()
      await chipCard(page).waitFor()
      assert.deepEqual(await cardSays(page), ["Auto-resets", "in 1d"], "the card by a tap")
      const [word, card] = await Promise.all([chipWord(page).boundingBox(), chipCard(page).locator("[data-side]").first().boundingBox()])
      assert.ok(card.y >= word.y + word.height, "under the word")
      await chipWord(page).tap()
      await chipCard(page).waitFor({ state: "detached" })
      await page.waitForTimeout(300)
      assert.equal(await menu(page).isVisible(), true, "the menu stays open")
      assert.equal(unpicks().length + anyPress().length, 0, "two taps on the word clear nothing and pick nothing")
    } finally {
      await close()
    }
  })

  for (const [engine, width] of [["chromium", 1280], ["webkit", 390]]) {
    test(`17. in ${engine}, at ${width} px, with a card of the menu's rows open, the chip's or Stability's, the first tap on a server's name picks it`, async () => {
      const ways = [["the chip's", "Auto-resets", (page) => chipWord(page)], ["Stability's", "Failures", (page) => row(page, "Paris").locator("[data-slot=bars]")]]
      for (const [whose, says, cell] of ways) {
        owners()
        prefer("group", AURORA, "l-ams")
        const picked = presses("l-fra").length
        const { page, close } = await open("", { width, engine, touch: true })
        try {
          await line(page, "EU").tap()
          await settledMenu(page)
          await cell(page).tap()
          await until(async () => (await openCards(page)).includes(says), `a tap opens ${whose} card`)
          await row(page, "Frankfurt").locator("[data-slot=option-name]").tap()
          await until(() => presses("l-fra").length === picked + 1, `at ${width} px the first tap on Frankfurt's name, ${whose} card open, to pick it`, 2_000)
          await menu(page).waitFor({ state: "detached" })
        } finally {
          await close()
        }
      }
    })

    test(`17. in ${engine}, at ${width} px, once the chip has gone with its card open, its pick run out or cleared from elsewhere, the first tap on a server's name picks it`, async () => {
      for (const ending of ["run out", "cleared"]) {
        owners()
        prefer("group", AURORA, "l-ams")
        const picked = presses("l-par").length
        const { page, close } = await open("", { width, engine, touch: true })
        try {
          await line(page, "EU").tap()
          await settledMenu(page)
          await chipWord(page).tap()
          await chipCard(page).waitFor()
          prefer("group", AURORA, ending === "run out" ? "l-ams" : null, 1 / 3600)
          await chip(page).waitFor({ state: "detached" })
          await chipCard(page).waitFor({ state: "detached" })
          await row(page, "Paris").locator("[data-slot=option-name]").tap()
          await until(() => presses("l-par").length === picked + 1, `at ${width} px, the pick ${ending}, the first tap on Paris's name to pick it`, 2_000)
        } finally {
          await close()
        }
      }
    })
  }

  test("17. at 1280 and 390 px, a chip that goes with its card open, its pick run out or cleared from elsewhere, takes its card with it: the pick made again opens no card by itself, and a tap on its word opens it", async () => {
    for (const [width, ending] of [[1280, "run out"], [390, "cleared"]]) {
      owners()
      prefer("group", AURORA, "l-ams")
      const { page, close } = await open("", { width, touch: true })
      try {
        await line(page, "EU").tap()
        await settledMenu(page)
        await chipWord(page).tap()
        await chipCard(page).waitFor()
        prefer("group", AURORA, ending === "run out" ? "l-ams" : null, 1 / 3600)
        await chip(page).waitFor({ state: "detached" })
        prefer("group", AURORA, "l-ams")
        await chipWord(page).waitFor()
        await page.waitForTimeout(400)
        assert.deepEqual(await openCards(page), [], `at ${width} px, the pick ${ending} and made again, no card opens by itself`)
        await chipWord(page).tap()
        await chipCard(page).waitFor()
      } finally {
        await close()
      }
    }
  })

  /** The first words of every card open on the page, the menu aside: "Auto-resets" for the chip's, "Failures" for Stability's. */
  const openCards = (page) => page.evaluate(() => [...document.querySelectorAll("[data-radix-popper-content-wrapper]")]
    .filter((w) => !w.querySelector("[cmdk-list]")).map((w) => w.innerText.split("\n")[0].trim()))
  /** Long enough for a card a hover was going to open or close to have done it. */
  const HOVER_SETTLES_MS = 1000
  const settledMenu = (page) => until(() => menu(page).evaluate((el) => el.getAnimations({ subtree: true }).length === 0), "the menu to settle")

  for (const [engine, width] of [["chromium", 1280], ["webkit", 390]]) {
    test(`17. in ${engine}, at ${width} px, the chip's card is one of the menu's cards: with the word focused the pointer on Stability leaves Stability's card alone open, and with Stability's open the focus on the word leaves the chip's alone`, async () => {
      owners()
      prefer("group", AURORA, "l-ams")
      const { page, close } = await open("", { width, engine })
      try {
        await line(page, "EU").click()
        await settledMenu(page)
        await chipWord(page).focus()
        await chipCard(page).waitFor()
        await row(page, "Amsterdam").locator("[data-slot=bars]").hover()
        await until(async () => (await openCards(page)).includes("Failures"), "the pointer opens Stability's card")
        await page.waitForTimeout(HOVER_SETTLES_MS)
        assert.deepEqual(await openCards(page), ["Failures"], `at ${width} px the word focused, then the pointer on Stability: Stability's card alone`)
        await menu(page).locator("[cmdk-input]").focus()
        await chipWord(page).focus()
        await chipCard(page).waitFor()
        await page.waitForTimeout(HOVER_SETTLES_MS)
        assert.deepEqual(await openCards(page), ["Auto-resets"], `at ${width} px Stability's card open, then the focus on the word: the chip's card alone`)
      } finally {
        await close()
      }
    })

    test(`17. in ${engine}, at ${width} px, a tap on a card of the menu's rows closes it and does nothing else, however it opened: the chip's by hover, focus or a tap, Stability's by hover or a tap`, async () => {
      owners()
      prefer("group", AURORA, "l-ams")
      const { page, close } = await open("", { width, engine, touch: true })
      const bars = () => row(page, "Paris").locator("[data-slot=bars]")
      const ways = [
        ["the chip's", "Auto-resets", "hover", () => chipWord(page).hover()],
        ["the chip's", "Auto-resets", "focus", () => chipWord(page).focus()],
        ["the chip's", "Auto-resets", "a tap", () => chipWord(page).tap()],
        ["Stability's", "Failures", "hover", () => bars().hover()],
        ["Stability's", "Failures", "a tap", () => bars().tap()],
      ]
      try {
        await line(page, "EU").tap()
        await settledMenu(page)
        for (const [whose, says, how, opens] of ways) {
          await opens()
          await until(async () => (await openCards(page)).includes(says), `${whose} card by ${how}`)
          const card = await page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: says }).locator("[data-side]").first().boundingBox()
          const [x, y] = [card.x + 8, card.y + card.height / 2]
          if (how === "hover") {
            await page.mouse.move(x, y)
            await page.waitForTimeout(HOVER_SETTLES_MS)
          }
          await page.touchscreen.tap(x, y)
          await until(async () => (await openCards(page)).length === 0, `at ${width} px a tap on ${whose} card opened by ${how} to close it`)
          await page.waitForTimeout(300)
          assert.equal(anyPress().length + unpicks().length, 0, `at ${width} px a tap on ${whose} card opened by ${how} picks nothing and clears nothing`)
          assert.equal(await menu(page).isVisible(), true, "the menu stays open")
          await page.mouse.move(0, 0)
        }
      } finally {
        await close()
      }
    })
  }
})
