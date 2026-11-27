// The page end to end against the fake daemon: a group or a source switched to one of its servers from a slot's line.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { ruleList, seedRules, slotView, splitRouteView } from "./fake-daemon.mjs"
import {
  servePage, addSlot, BASE, board, creates, daemon, ENGINES, fading, freeze, highlightOf, nav, newSlot, open, opened, requests, thaw,
  tile, toast, until,
} from "./page-harness.mjs"
import {
  anyPress, AURORA, busy, failedToast, hold, line, menu, owners, painted, pick, pickByKeys, pressedFor, presses, row, says, settled, switching,
} from "./switch-harness.mjs"

servePage()

/** Holds the next popover to close at the first frame of its fade, however long the steps after take, so it stays there, closed. */
const freezeAsItCloses = (page) => page.evaluate(() => {
  const look = () => {
    const fading = [...document.querySelectorAll('[data-slot=popover-content][data-state="closed"]')].flatMap((e) => e.getAnimations())
    if (fading.length === 0) return requestAnimationFrame(look)
    fading.forEach((a) => a.pause())
  }
  requestAnimationFrame(look)
})

describe("switching a group or a source to one of its servers", () => {
  /** Holds every attempt of a press from now on until the returned release lets them through, so the page's resends under the
   * press's key wait too. With `answers`, each attempt reaches the daemon first and its answer is what waits. */
  async function holdAll(page, { answers = false } = {}) {
    let release
    const released = new Promise((r) => { release = r })
    await page.route((url) => url.pathname.includes("/preferred/"), async (route) => {
      const response = answers ? await route.fetch().catch(() => null) : null
      await released
      await (response ? route.fulfill({ response }) : route.continue()).catch(() => {})
    })
    return () => release()
  }

  test("17. a box on a group or a source opens its owner's servers from its server line; a box on a server or Direct has a plain line and nothing to open", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").waitFor()
      assert.equal(await says(page, "Lab").getAttribute("title"), "Server of Aurora: Frankfurt", "a source is an owner as a group is, and the line's name holds what it shows")
      assert.equal(await says(page, "EU").getAttribute("title"), "Server of All Aurora: Amsterdam")
      assert.equal(await line(page, "EU").getAttribute("aria-label"), "Server of All Aurora: Amsterdam", "the whole line is one control, named by what it shows")
      assert.equal(await line(page, "EU").getAttribute("aria-haspopup"), "dialog", "and it opens the owner's servers")
      for (const slot of ["Office", "Kids"]) assert.equal(await line(page, slot).count(), 0, `${slot} has no line to open`)
      assert.equal(await line(page, "EU").locator("svg.lucide-chevron-down").count(), 1, "the line ends in the chevron")
      assert.equal(await board(page).locator("svg.lucide-pin").count(), 0, "no pin anywhere on the board")
    } finally {
      await close()
    }
  })

  test("17. a press names every slot of its owner before it, lists the owner's servers alone in the daemon's order, and moves every slot of the owner and no other", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await menu(page).locator("[cmdk-group-heading]").waitFor()
      const listed = await menu(page).getByRole("option").locator("[data-slot=option-name]").allInnerTexts()
      assert.deepEqual(listed, ["Frankfurt", "Amsterdam", "Paris"], "the daemon's order, and no Direct, Block, source or group")
      await row(page, "Amsterdam").getByRole("img", { name: "In use: EU, Home" }).waitFor()
      assert.equal(await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).innerText(), "All Aurora")
      await pick(page, "Paris")
      await menu(page).waitFor({ state: "detached" })
      for (const slot of ["EU", "Home"]) await says(page, slot).getByText("Paris").waitFor()
      assert.equal(presses("l-par").length, 1)
      assert.deepEqual(pressedFor("l-par"), [3600], "for 1h, the length a menu opens with")
      assert.equal(presses("l-par")[0].contentType, "application/json")
      await tile(page, "Lab").getByText("Frankfurt").waitFor()
      assert.equal(await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).innerText(), "All Aurora", "the Exit stays the group")
    } finally {
      await close()
    }
  })

  /** Each look the server lines of `slots` take from now on, as the page draws them: what the line says, its chevrons and its
   * spinners, and the spinners in any open menu. */
  async function watchLines(page, slots) {
    await page.evaluate((names) => {
      const seen = Object.fromEntries(names.map((name) => [name, []]))
      const count = (root, css) => root.querySelectorAll(css).length
      const look = (name) => {
        const at = document.querySelector(`[role=group][aria-label="${name}"] [data-slot=slot-line]`)
        if (!at) return "no line"
        const says = at.querySelector("[role=status]")?.getAttribute("aria-label") ?? at.querySelector("[data-slot=switch-line]")?.getAttribute("title") ?? at.textContent
        const menus = [...document.querySelectorAll("[data-radix-popper-content-wrapper]")].reduce((n, m) => n + count(m, "[data-slot=spinner]"), 0)
        return `${says} | chevron ${count(at, "svg.lucide-chevron-down")} | spinner ${count(at, "[data-slot=spinner]")} | menu spinner ${menus}`
      }
      const read = () => {
        for (const name of names) {
          const now = look(name)
          if (seen[name].at(-1) !== now) seen[name].push(now)
        }
      }
      read()
      new MutationObserver(read).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
      window.__lines = seen
    }, slots)
    return () => page.evaluate(() => window.__lines)
  }

  for (const first of ["the answer", "a landing"]) {
    test(`17. one press is one wait, ${first} first: the menu closes at the press, and every box of the owner is Switching to the server from there until its slot lands, never its old server and never a second spinner`, async () => {
      owners()
      daemon.set({ holdPreferLanding: true })
      const { page, close } = await open("")
      const release = await (first === "the answer" ? hold(page) : holdAll(page, { answers: true }))
      try {
        await line(page, "EU").waitFor()
        const lines = await watchLines(page, ["EU", "Home"])
        await line(page, "EU").click()
        await pick(page, "Paris")
        await menu(page).waitFor({ state: "detached", timeout: 1000 })
        if (first === "the answer") assert.equal(presses("l-par").length, 0, "closed while the press is still on its way")
        for (const slot of ["EU", "Home"]) await switching(page, slot, "Paris").waitFor()
        assert.equal(await busy(line(page, "Home")), true, "the owner's other box takes no press")
        if (first === "a landing") {
          await until(() => presses("l-par").some((r) => r.status === 200), "the daemon took the press")
          daemon.readback("eu")
          await says(page, "EU").getByText("Paris").waitFor()
          assert.equal(await switching(page, "Home", "Paris").count(), 1, "Home still lands")
          assert.equal(await busy(line(page, "EU")), true, "EU, landed, takes no second press while the write is out")
          await line(page, "EU").click({ force: true })
          await painted(page)
          assert.equal(await menu(page).count(), 0, "and opens no menu")
          release()
          await until(async () => !(await busy(line(page, "EU"))), "the write settled")
          assert.equal(await switching(page, "Home", "Paris").count(), 1, "Home still lands once the write settled")
        } else {
          release()
          await until(() => presses("l-par").some((r) => r.status === 200), "the press answered")
          const pressed = daemon.log().findIndex((r) => r.method === "POST" && r.path.endsWith("/preferred/l-par"))
          await until(() => daemon.log().slice(pressed + 1).some((r) => r.method === "GET" && r.path.endsWith("/api/state") && r.status === 200), "a read of the state after the press")
          await page.waitForTimeout(200)
          await painted(page)
          for (const slot of ["EU", "Home"]) assert.equal(await switching(page, slot, "Paris").count(), 1, `${slot} is still Switching to Paris once the pass is answered`)
          daemon.readback("eu")
          await says(page, "EU").getByText("Paris").waitFor()
          assert.equal(await switching(page, "Home", "Paris").count(), 1, "Home still lands")
        }
        daemon.readback("home")
        await says(page, "Home").getByText("Paris").waitFor()
        /* A line Switching to Paris already names Paris, so its landing is the Switching going. */
        await switching(page, "Home", "Paris").waitFor({ state: "detached" })
        const ONE_WAIT = [
          "Server of All Aurora: Amsterdam | chevron 1 | spinner 0 | menu spinner 0",
          "Switching to Paris | chevron 0 | spinner 1 | menu spinner 0",
          "Server of All Aurora: Paris · Manual · ends in 1h (failover stays active) | chevron 1 | spinner 0 | menu spinner 0",
        ]
        assert.deepEqual(await lines(), { EU: ONE_WAIT, Home: ONE_WAIT }, "every look of each box's line from before the press to its landing")
      } finally {
        await close()
      }
    })
  }

  test("17. a box's flag stands where it stood as its line goes from Switching to to the server landed", async () => {
    owners()
    daemon.set({ holdPreferLanding: true })
    const { page, close } = await open("")
    try {
      const flag = async () => {
        const box = await tile(page, "EU").locator("[data-slot=slot-line] img").boundingBox()
        return { x: Math.round(box.x * 2) / 2, y: Math.round(box.y * 2) / 2 }
      }
      await line(page, "EU").click()
      await pick(page, "Paris")
      await switching(page, "EU", "Paris").waitFor()
      await until(() => presses("l-par").some((r) => r.status === 200), "the press answered")
      await page.mouse.move(0, 0)
      await painted(page)
      const pending = await flag()
      daemon.readback("eu")
      await says(page, "EU").getByText("Paris").waitFor()
      await painted(page)
      assert.deepEqual(await flag(), pending, "Paris's flag where it stood while EU was Switching to it")
    } finally {
      await close()
    }
  })

  test("17. a failed or unrun check moves nothing: the toast says the server and why, and the menu opened by hand has its row saying Failed or Not run with the reason under its name, and the row takes another press", async () => {
    owners()
    const { page, close } = await open("")
    try {
      for (const [verdict, words, reason] of [["failed", "Failed", "No response"], ["unknown", "Not run", "No route"]]) {
        daemon.set({ preferVerdict: verdict })
        await line(page, "EU").click()
        await pick(page, "Paris")
        await failedToast(page, "Paris", words.toLowerCase(), reason).waitFor()
        await tile(page, "EU").getByText("Amsterdam").waitFor()
        assert.equal(await opened(page).count(), 0, "no menu opens")
        await settled(page)
        await line(page, "EU").click()
        await row(page, "Paris").getByText(words, { exact: true }).waitFor()
        assert.equal(await menu(page).getByText(reason, { exact: true }).count(), 1, "on its own row alone")
        assert.equal(await busy(row(page, "Paris")), false, "another pick is one row away")
        await page.keyboard.press("Escape")
        await menu(page).waitFor({ state: "detached" })
      }
    } finally {
      await close()
    }
  })

  test("17. on a phone a failed check's reason stands under its row's name, which stays whole, and the rows below move down for it", async () => {
    owners()
    const { page, close } = await open("", { width: 390 })
    try {
      for (const [verdict, words, reason] of [["failed", "Failed", "No response"], ["unknown", "Not run", "No route"]]) {
        daemon.set({ preferVerdict: verdict })
        await line(page, "EU").click()
        await pick(page, "Frankfurt")
        await failedToast(page, "Frankfurt", words.toLowerCase(), reason).waitFor()
        await settled(page)
        await line(page, "EU").click()
        await row(page, "Frankfurt").getByText(reason, { exact: true }).waitFor()
        await row(page, "Frankfurt").getByText(words, { exact: true }).waitFor()
        const laid = await page.evaluate((reason) => {
          const options = [...document.querySelectorAll("[cmdk-item]")]
          const failed = options.find((o) => o.textContent.includes("Frankfurt"))
          const name = failed.querySelector("[data-slot=option-name]")
          const said = [...failed.querySelectorAll("span")].find((e) => e.textContent === reason).getBoundingClientRect()
          const named = name.getBoundingClientRect()
          const boxes = options.map((o) => o.getBoundingClientRect())
          return {
            whole: name.scrollWidth <= name.clientWidth,
            under: said.top >= named.bottom - 0.5,
            apart: boxes.every((b, k) => k === 0 || b.top >= boxes[k - 1].bottom - 0.5),
            floating: document.querySelectorAll("[data-radix-popper-content-wrapper]").length,
          }
        }, reason)
        assert.deepEqual(laid, { whole: true, under: true, apart: true, floating: 1 }, `${words}: the name whole, the reason under it, no row over another, no card but the menu`)
        await page.keyboard.press("Escape")
        await menu(page).waitFor({ state: "detached" })
      }
    } finally {
      await close()
    }
  })

  /** EU and Home on the source Acme, on the first of its 12 servers. */
  function onAcme() {
    daemon.addAcme()
    const first = daemon.source("acme").order[0]
    const exit = { kind: "source", source: "acme" }
    const at = (id, name, minute) => {
      const view = slotView(id, 3, { name, exit })
      return { ...view, createdAt: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString(), server: first, appliedServer: first, runtime: { ...view.runtime, applied: { kind: "up", server: first } } }
    }
    daemon.set({ slots: new Map([at("eu", "EU", 1), at("home", "Home", 2)].map((x) => [x.id, x])) })
  }

  test("17. on a phone the menu shows every server's name and source whole, a long one on a second line, and Ping and Stability stand where a one-line row has them", async () => {
    owners()
    const relabel = { "l-par": { label: "Netherlands · EDGE-STANDBY", name: { remarks: "Netherlands", tag: "EDGE-STANDBY" } }, "l-ams": { label: "Frankfurt · backup", name: { remarks: "Frankfurt", tag: "backup" } } }
    daemon.set({
      catalogue: daemon.catalogue().map((l) => ({ ...l, ...relabel[l.id] })),
      sources: new Map([["aurora", { ...daemon.source("aurora"), name: "Steady" }]]),
    })
    const { page, close } = await open("", { width: 390 })
    try {
      await line(page, "EU").click()
      await row(page, "EDGE-STANDBY").waitFor()
      await until(() => menu(page).evaluate((el) => el.getAnimations({ subtree: true }).length === 0), "the menu to settle")
      const rows = await menu(page).evaluate((el) => [...el.querySelectorAll("[cmdk-item]")].map((o) => {
        const name = o.querySelector("[data-slot=option-name]")
        const words = name.parentElement
        const box = o.getBoundingClientRect()
        const at = (cell) => { const r = cell.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right), Math.round(r.top - box.top)] }
        const bars = o.querySelector("[data-slot=bars]").parentElement
        return {
          words: words.textContent,
          whole: name.scrollWidth <= name.clientWidth && words.scrollWidth <= words.clientWidth && words.scrollHeight <= words.clientHeight,
          lines: Math.round(words.getBoundingClientRect().height / parseFloat(getComputedStyle(words).lineHeight)),
          cells: [at(bars.previousElementSibling), at(bars)],
        }
      }))
      assert.deepEqual(rows.map((r) => [r.words, r.whole]), [["Frankfurt · Steady", true], ["Frankfurt · backup · Steady", true], ["Netherlands · EDGE-STANDBY · Steady", true]], "every name and source whole")
      assert.ok(rows[2].lines > 1, "the long name takes a second line")
      assert.equal(rows[0].lines, 1, "a short name keeps one line")
      for (const r of rows.slice(1)) assert.deepEqual(r.cells, rows[0].cells, `${r.words}: Ping and Stability where a one-line row has them`)
    } finally {
      await close()
    }
  })

  test("17. the keyboard's focus stays on the pressing box's line through a press by Enter, its landing, and a failure the toast says", async () => {
    owners()
    daemon.set({ holdPreferLanding: true })
    const { page, close } = await open("")
    try {
      const onEU = () => tile(page, "EU").locator("[data-slot=slot-line]").evaluate((el) => el.contains(document.activeElement))
      const pressByKeys = async (server) => {
        await page.keyboard.press("Enter")
        await menu(page).locator("[cmdk-input]").waitFor()
        await pickByKeys(page, server)
        await menu(page).waitFor({ state: "detached" })
      }
      await line(page, "EU").focus()
      await pressByKeys("Paris")
      await switching(page, "EU", "Paris").waitFor()
      await painted(page)
      assert.equal(await onEU(), true, "on EU's line at the press")
      await until(() => presses("l-par").some((r) => r.status === 200), "the press answered")
      daemon.readback("eu")
      daemon.readback("home")
      await says(page, "EU").getByText("Paris").waitFor()
      await painted(page)
      assert.equal(await onEU(), true, "on EU's line once it landed")

      daemon.set({ preferVerdict: "failed" })
      const release = await holdAll(page)
      await pressByKeys("Frankfurt")
      await switching(page, "Home", "Frankfurt").hover()
      await page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Switching to Frankfurt" }).waitFor()
      release()
      await toast(page, "Frankfurt").filter({ hasText: "failed" }).waitFor()
      await painted(page)
      assert.equal(await onEU(), true, "on EU's line once the toast said its failure")
      assert.equal(await line(page, "EU").evaluate((el) => el === document.activeElement), true, "the line itself, so Enter opens its menu")
    } finally {
      await close()
    }
  })

  /* By keys, Paris then Frankfurt as the menu fades; by the pointer, a click on Paris, then one on Frankfurt's row as it fades. */
  for (const [by, verdict] of [["keys", "succeeded"], ["keys", "failed"], ["pointer", "succeeded"]]) {
    test(`17. from a pick its menu takes no other: a second pick by ${by} as it closes sends nothing, and the pick ${verdict === "failed" ? "that fails is still said" : "is the one every box is Switching to"}`, async () => {
      owners()
      daemon.set({ holdPreferLanding: true, preferVerdict: verdict })
      const { page, close } = await open("", { noCheck: true })
      try {
        const release = verdict === "failed" ? await hold(page) : () => {}
        await line(page, "Home").click()
        await menu(page).locator("[cmdk-input]").waitFor()
        const frankfurt = await row(page, "Frankfurt").boundingBox()
        const lines = await watchLines(page, ["EU", "Home"])
        if (by === "keys") {
          await page.keyboard.press("End")
          await page.keyboard.press("Enter")
        } else await pick(page, "Paris")
        await freeze(page)
        if (verdict === "succeeded") {
          await until(() => presses("l-par").some((r) => r.status === 200), "Paris answered")
          const pressed = daemon.log().findIndex((r) => r.method === "POST" && r.path.endsWith("/preferred/l-par"))
          await until(() => daemon.log().slice(pressed + 1).some((r) => r.method === "GET" && r.path.endsWith("/api/state") && r.status === 200), "a read of the state after Paris's answer")
          await page.waitForTimeout(200)
        }
        assert.equal(await fading(page).count(), 1, "the menu still on screen, fading")
        if (by === "keys") {
          await page.keyboard.press("Home")
          await page.keyboard.press("Enter")
        } else await page.mouse.click(frankfurt.x + frankfurt.width / 2, frankfurt.y + frankfurt.height / 2)
        await painted(page)
        release()
        if (verdict === "failed") {
          await failedToast(page, "Paris").waitFor()
          for (const slot of ["EU", "Home"]) await says(page, slot).getByText("Amsterdam").waitFor()
        } else {
          await page.waitForTimeout(300)
          daemon.readback("eu")
          daemon.readback("home")
          for (const slot of ["EU", "Home"]) await says(page, slot).getByText("Paris").waitFor()
          const seen = await lines()
          for (const slot of ["EU", "Home"]) assert.equal(seen[slot].some((look) => look.includes("Frankfurt")), false, `${slot} never Switching to Frankfurt`)
        }
        assert.deepEqual(daemon.log().filter((r) => r.method !== "GET").map((r) => `${r.method} ${r.path}`), [`POST ${BASE}api/groups/${AURORA}/preferred/l-par`], "Paris alone is sent, and nothing else")
      } finally {
        await close()
      }
    })
  }

  /* By keys or the pointer, answered at once or once its menu has gone; WebKit for what a press leaves focused. */
  for (const [engine, by, late] of [["chromium", "keys", false], ["chromium", "keys", true], ["chromium", "pointer", true], ["webkit", "pointer", false]]) {
    test(`17. in ${engine}, a failed check pressed by ${by}${late ? " and answered once its menu has gone" : ""} is the toast, the server and its reason, and opens nothing: both boxes are back on the server they never left, and the focus is ${by === "keys" ? "on the pressing line" : "where it was"}`, async () => {
      owners()
      daemon.set({ preferVerdict: "failed" })
      const { page, close } = await open("", { engine })
      try {
        const release = late ? await hold(page) : () => {}
        if (by === "keys") {
          await line(page, "EU").focus()
          await page.keyboard.press("Enter")
          await menu(page).locator("[cmdk-input]").waitFor()
          await pickByKeys(page, "Paris")
        } else {
          await line(page, "EU").click()
          await pick(page, "Paris")
        }
        await menu(page).waitFor({ state: "detached" })
        const focused = await page.evaluateHandle(() => document.activeElement)
        if (late) {
          await page.waitForTimeout(450)
          release()
        }
        await failedToast(page, "Paris").waitFor()
        for (const slot of ["EU", "Home"]) await says(page, slot).getByText("Amsterdam").waitFor()
        await painted(page)
        await page.waitForTimeout(200)
        assert.equal(await menu(page).count(), 0, "no menu opens")
        assert.equal(await page.evaluate((el) => document.activeElement === el, focused), true, "the focus where the press left it")
        if (by === "keys") assert.equal(await line(page, "EU").evaluate((el) => el === document.activeElement), true, "on EU's line, so Enter opens its menu")
        assert.equal(await says(page, "EU").getByRole("img", { name: /Failed|Not run/ }).count(), 0, "no Test dot beside the ping of the server EU still serves")
        assert.equal(await line(page, "EU").locator("svg.lucide-chevron-down").count(), 1, "the line keeps its chevron, the way to the answer")
        assert.equal(anyPress().length, 1)
      } finally {
        await close()
      }
    })
  }

  for (const [engine, by] of [["chromium", "keys"], ["chromium", "pointer"], ["webkit", "pointer"]]) {
    test(`17. in ${engine}, a check pressed by ${by} that fails while its menu fades is the toast alone: the fading menu draws no new answer`, async () => {
      owners()
      daemon.set({ preferVerdict: "failed" })
      const { page, close } = await open("", { engine })
      try {
        const release = await hold(page)
        if (by === "keys") {
          await line(page, "EU").focus()
          await page.keyboard.press("Enter")
          await menu(page).locator("[cmdk-input]").waitFor()
          await page.keyboard.type("Paris")
          await freezeAsItCloses(page)
          await page.keyboard.press("Enter")
        } else {
          await line(page, "EU").click()
          await row(page, "Paris").waitFor()
          await freezeAsItCloses(page)
          await pick(page, "Paris")
        }
        await fading(page).waitFor()
        release()
        await failedToast(page, "Paris").waitFor()
        for (const slot of ["EU", "Home"]) await says(page, slot).getByText("Amsterdam").waitFor()
        await painted(page)
        assert.equal(await fading(page).count(), 1, "the menu still on screen, fading")
        assert.equal(await fading(page).getByText(/^(Failed|No response)$/).count(), 0, "the fading menu draws no new answer")
        await thaw(page)
        await menu(page).waitFor({ state: "detached" })
        await line(page, "EU").click()
        await row(page, "Paris").getByText("No response", { exact: true }).waitFor()
      } finally {
        await close()
      }
    })
  }

  for (const [engine, how] of [["chromium", "Escape"], ["chromium", "a press outside it"], ["webkit", "a press outside it"]]) {
    test(`17. in ${engine}, a server menu closed by ${how} and opened again by hand as it fades has the keys in its search, so the first letters typed filter it`, async () => {
      owners()
      const { page, close } = await open("", { engine })
      try {
        const search = menu(page).locator("[cmdk-input]")
        await line(page, "EU").click()
        await search.waitFor()
        await until(() => menu(page).evaluate((el) => el.getAnimations({ subtree: true }).length === 0), "the menu to settle")
        await freezeAsItCloses(page)
        if (how === "Escape") await page.keyboard.press("Escape")
        else await page.mouse.click(1300, 860)
        await fading(page).waitFor()
        await line(page, "EU").click()
        await opened(page).waitFor()
        await page.keyboard.type("Par")
        assert.equal(await search.inputValue(), "Par", "the letters in the search")
        assert.deepEqual(await menu(page).getByRole("option").locator("[data-slot=option-name]").allInnerTexts(), ["Paris"], "and the list filtered by them")
      } finally {
        await close()
      }
    })
  }

  for (const engine of ENGINES) {
    test(`17. in ${engine}, on a phone a failed check under a still pointer is the toast alone, and Enter then opens the menu by hand and sends nothing`, async () => {
      onAcme()
      daemon.set({ preferVerdict: "failed" })
      const { page, close } = await open("", { width: 390, engine })
      try {
        await line(page, "EU").click()
        await menu(page).locator("[cmdk-item]").last().scrollIntoViewIfNeeded()
        await menu(page).locator("[cmdk-item]").last().click()
        await toast(page, "failed").getByText("No response", { exact: true }).waitFor()
        await painted(page)
        await page.waitForTimeout(300)
        assert.equal(await menu(page).count(), 0, "no menu under the pointer")
        await page.keyboard.press("Enter")
        await menu(page).locator("[cmdk-input]").waitFor()
        await painted(page)
        await page.waitForTimeout(300)
        assert.equal(anyPress().length, 1, "the one press")
      } finally {
        await close()
      }
    })
  }

  test("17. the menu opened by hand after a failed check opens as every menu does, its search empty and its first pickable row highlighted, the failed row saying Failed with its reason, and it picks what the reader picks", async () => {
    owners()
    daemon.set({ preferVerdict: "failed" })
    const { page, close } = await open("")
    try {
      const search = menu(page).locator("[cmdk-input]")
      await line(page, "EU").click()
      await search.fill("Par")
      await pick(page, "Paris")
      await failedToast(page, "Paris").waitFor()
      await settled(page)
      await line(page, "EU").click()
      await row(page, "Paris").getByText("Failed", { exact: true }).waitFor()
      assert.equal(await row(page, "Paris").getByText("No response", { exact: true }).count(), 1, "the reason under its name")
      assert.equal(await search.inputValue(), "", "the search empty")
      assert.deepEqual(await highlightOf(menu(page)), { drawn: ["server:l-fra"], named: "server:l-fra" }, "the first pickable row highlighted")
      await search.fill("Frankfurt")
      await page.keyboard.press("Escape")
      await menu(page).waitFor({ state: "detached" })
      await line(page, "EU").click()
      await row(page, "Frankfurt").waitFor()
      assert.deepEqual(await highlightOf(menu(page)), { drawn: ["server:l-fra"], named: "server:l-fra" }, "the one match highlighted")
      await page.keyboard.press("Enter")
      await failedToast(page, "Frankfurt").waitFor()
      await settled(page)
      await line(page, "EU").click()
      await pick(page, "Paris")
      await failedToast(page, "Paris").waitFor()
      assert.deepEqual(anyPress().map((r) => r.path.split("/").at(-1)), ["l-par", "l-fra", "l-par"], "each server the reader picked")
    } finally {
      await close()
    }
  })

  /** The middle of where the open menu's first pickable row covers `under`, and that row's value. */
  const rowOver = async (page, under) => {
    await until(() => menu(page).evaluate((el) => el.getAnimations({ subtree: true }).length === 0), "the menu to settle")
    const box = await under.boundingBox()
    return menu(page).evaluate((root, box) => {
      for (const row of root.querySelectorAll('[cmdk-item]:not([aria-disabled="true"])')) {
        const r = row.getBoundingClientRect()
        const [top, bottom, left, right] = [Math.max(r.top, box.y), Math.min(r.bottom, box.y + box.height), Math.max(r.left, box.x), Math.min(r.right, box.x + box.width)]
        if (bottom - top > 4 && right - left > 4) return { x: (left + right) / 2, y: (top + bottom) / 2, value: row.getAttribute("data-value") }
      }
      return null
    }, box)
  }
  const slotWrites = () => daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(BASE + "api/slots/"))

  for (const engine of ENGINES) {
    test(`17. in ${engine}, on a phone a server double clicked where its menu covers Add is switched to by the first click, and its failed check is the toast alone: the menu fading out takes the second click and a double click more, and a click once it has gone opens the new slot's card and makes nothing`, async () => {
      onAcme()
      daemon.set({ preferVerdict: "failed" })
      const { page, close } = await open("", { width: 390, engine })
      try {
        const release = await hold(page)
        await line(page, "EU").click()
        const at = await rowOver(page, addSlot(page))
        assert.ok(at, "a server's row over Add")
        await page.mouse.move(at.x, at.y)
        await page.mouse.down({ clickCount: 1 })
        await page.mouse.up({ clickCount: 1 })
        await freeze(page)
        await page.mouse.down({ clickCount: 2 })
        await page.mouse.up({ clickCount: 2 })
        release()
        await failedToast(page, "").waitFor()
        assert.equal(await fading(page).count(), 1, "the menu still on screen, fading")
        await page.mouse.down({ clickCount: 1 })
        await page.mouse.up({ clickCount: 1 })
        await page.mouse.down({ clickCount: 2 })
        await page.mouse.up({ clickCount: 2 })
        await painted(page)
        await page.waitForTimeout(300)
        assert.deepEqual(anyPress().map((r) => `server:${r.path.split("/").at(-1)}`), [at.value], "the server clicked, tested once")
        assert.equal(slotWrites().length, 0, "Add pressed nothing")
        assert.equal(await opened(page).count(), 0, "and no menu opens")
        assert.equal(await line(page, "EU").evaluate((el) => el === document.activeElement), true, "the focus on EU's line")
        await thaw(page)
        await menu(page).waitFor({ state: "detached" })
        await page.mouse.click(at.x, at.y)
        await newSlot(page).waitFor()
        await page.waitForTimeout(300)
        assert.equal(slotWrites().length, 0, "a click once the menu has gone opens the card, and makes nothing")
      } finally {
        await close()
      }
    })
  }

  /** The menu's row over Add tapped, which switches to it, then the same place tapped again `after` ms later and once more, on the menu
   * fading or gone: those taps may open the new slot's card, and none makes a VPN Client. */
  const strayTaps = async (page, at, after) => {
    await page.mouse.click(at.x, at.y)
    await page.waitForTimeout(after)
    await page.mouse.click(at.x, at.y)
    await page.waitForTimeout(150)
    await page.mouse.click(at.x, at.y)
    await page.waitForTimeout(400)
    assert.equal(creates().length, 0, `taps ${after} ms after the pick and after them made no VPN Client`)
  }
  /** A phone's screen as Safari leaves it under its bars, where the middle of the screen is where Add stands. */
  const PHONE = { width: 390, height: 664 }
  for (const [engine, after] of [["chromium", 150], ["webkit", 500], ["chromium", 700]]) {
    test(`19. in ${engine}, on a phone a server switched to where its menu covers Add, and the place tapped again ${after} ms later and once more, makes no VPN Client`, async () => {
      onAcme()
      const { page, close } = await open("", { ...PHONE, engine })
      try {
        await line(page, "EU").click()
        const at = await rowOver(page, addSlot(page))
        assert.ok(at, "a server's row over Add")
        /* The Test held, as a slow one is, so the board stands as it did under the menu. */
        const release = await hold(page)
        await strayTaps(page, at, after)
        release()
        await until(() => anyPress().length > 0, "the held Test let through")
        await page.waitForTimeout(200)
        assert.deepEqual(anyPress().map((r) => `server:${r.path.split("/").at(-1)}`), [at.value], "the server picked, once")
        assert.equal(creates().length, 0, "and still no VPN Client")
      } finally {
        await close()
      }
    })

    test(`19. in ${engine}, on a phone an exit picked where the Exit menu covers Add and the place tapped again ${after} ms later and once more makes no VPN Client`, async () => {
      onAcme()
      /* EU on Direct, so its source's row is a change. */
      const eu = { ...slotView("eu", 3, { name: "EU", exit: { kind: "direct" } }), createdAt: new Date(Date.UTC(2026, 10, 1, 0, 1)).toISOString() }
      daemon.set({ slots: new Map([["eu", eu], ["home", daemon.slot("home")]]) })
      const { page, close } = await open("", { ...PHONE, engine })
      try {
        await page.getByRole("combobox", { name: "Exit of EU" }).click()
        const at = await rowOver(page, addSlot(page))
        assert.ok(at, "an exit's row over Add")
        await strayTaps(page, at, after)
        assert.equal(slotWrites().filter((r) => r.path.endsWith("/eu")).length, 1, "the exit picked, once")
      } finally {
        await close()
      }
    })
  }

  for (const end of ["failed", "landed"]) {
    test(`17. Enter held on a row switches to it once, and held on through its ${end === "failed" ? "failed check" : "landing"} opens nothing, and pressed again it opens the menu`, async () => {
      owners()
      daemon.set(end === "failed" ? { preferVerdict: "failed" } : { holdPreferLanding: true })
      const { page, close } = await open("")
      try {
        /* Playwright sends every down of a key already down as a repeat. */
        const held = async (ms) => { for (const stop = Date.now() + ms; Date.now() < stop;) { await page.keyboard.down("Enter"); await page.waitForTimeout(30) } }
        await line(page, "EU").focus()
        await page.keyboard.press("Enter")
        await menu(page).locator("[cmdk-input]").waitFor()
        await page.keyboard.type("Paris")
        const release = await hold(page)
        await page.keyboard.down("Enter")
        await held(360)
        await menu(page).waitFor({ state: "detached" })
        release()
        if (end === "failed") await failedToast(page, "Paris").waitFor()
        else {
          await until(() => presses("l-par").some((r) => r.status === 200), "the press answered")
          daemon.readback("eu")
          daemon.readback("home")
          await says(page, "EU").getByText("Paris").waitFor()
        }
        await held(300)
        assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, "nothing opens while Enter is held")
        await page.keyboard.up("Enter")
        await page.keyboard.press("Enter")
        await menu(page).locator("[cmdk-input]").waitFor()
        assert.equal(anyPress().length, 1, "the one press")
      } finally {
        await close()
      }
    })

    test(`17. Space pressed on the waiting line and let go after its ${end === "failed" ? "failed check" : "landing"} opens nothing, and pressed again it opens the menu`, async () => {
      owners()
      daemon.set(end === "failed" ? { preferVerdict: "failed" } : { holdPreferLanding: true })
      const { page, close } = await open("")
      try {
        await line(page, "EU").focus()
        await page.keyboard.press("Enter")
        await menu(page).locator("[cmdk-input]").waitFor()
        const release = await hold(page)
        await pickByKeys(page, "Paris")
        await switching(page, "EU", "Paris").waitFor()
        assert.equal(await line(page, "EU").evaluate((el) => el === document.activeElement && el.getAttribute("aria-disabled") === "true"), true, "the focus on the waiting line")
        await page.keyboard.down(" ")
        release()
        if (end === "failed") await failedToast(page, "Paris").waitFor()
        else {
          await until(() => presses("l-par").some((r) => r.status === 200), "the press answered")
          daemon.readback("eu")
          daemon.readback("home")
          await says(page, "EU").getByText("Paris").waitFor()
        }
        await until(async () => (await line(page, "EU").getAttribute("aria-disabled")) === null, "the line takes a press again")
        await page.keyboard.up(" ")
        await painted(page)
        await page.waitForTimeout(200)
        assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, "nothing opens as Space comes up")
        await page.keyboard.press(" ")
        await menu(page).locator("[cmdk-input]").waitFor()
        assert.equal(anyPress().length, 1, "the one press")
      } finally {
        await close()
      }
    })
  }

  test("17. on a phone a tap on the line right after a pick by keys that failed opens its menu", async () => {
    onAcme()
    daemon.set({ preferVerdict: "failed" })
    const { page, close } = await open("", { width: 390, touch: true })
    try {
      await line(page, "EU").tap()
      await menu(page).locator("[cmdk-input]").waitFor()
      await page.keyboard.press("End")
      await page.keyboard.press("Enter")
      await toast(page, "failed").getByText("No response", { exact: true }).waitFor()
      await line(page, "EU").tap()
      await menu(page).locator("[cmdk-input]").waitFor()
      assert.equal(anyPress().length, 1, "the one press")
    } finally {
      await close()
    }
  })
  const stale = (route) => route.fulfill({
    status: 412, contentType: "application/json", headers: { "Sidegate-Revision": "1", ETag: '"1"' },
    body: JSON.stringify({ kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: 1 }),
  })

  /** Whether the open menu's `server` row says a failed check, its word or its reason. */
  const failedRow = async (page, server) => (await row(page, server).getByText(/^(Failed|No response)$/).count()) > 0
  /** `slot`'s menu opened by hand, its `server` row waited for. */
  const openMenu = async (page, slot, server = "Paris") => {
    await line(page, slot).click()
    await row(page, server).waitFor()
  }
  const closeMenu = async (page) => {
    await page.keyboard.press("Escape")
    await menu(page).waitFor({ state: "detached" })
  }
  /** Off the board by the Menu's link to `route`, and the board gone. */
  const leave = async (page, route) => {
    await nav(page).locator(`a[href$="${route}"]`).click()
    await board(page).waitFor({ state: "detached" })
  }
  const back = async (page) => {
    await nav(page).getByRole("link", { name: "Dashboard" }).click()
    await board(page).waitFor()
  }
  /** EU's press of Paris, held at the daemon's door until the returned release lets it through. */
  async function pressHeld(page) {
    let release
    const released = new Promise((done) => { release = done })
    let held = 0
    await page.route((url) => url.pathname.endsWith("/preferred/l-par"), async (route) => { held++; await released; await route.continue().catch(() => {}) }, { times: 1 })
    await line(page, "EU").click()
    await pick(page, "Paris")
    await until(() => held > 0, "EU's Paris held")
    return () => release()
  }
  /** Until Paris's `n`th press is answered. */
  const answered = (n = 1) => until(() => presses("l-par").filter((r) => r.status === 200).length >= n, `Paris's press ${n} answered`)

  test("17. a failed check is the owner's: one press, one toast, and the menu of every box of the owner opened by hand has it on its row", async () => {
    owners()
    daemon.set({ preferVerdict: "failed" })
    const { page, close } = await open("")
    try {
      await line(page, "Home").click()
      await pick(page, "Paris")
      await failedToast(page, "Paris").waitFor()
      await settled(page)
      await painted(page)
      assert.equal(await toast(page, "Paris").count(), 1, "one toast for the owner's one press")
      for (const slot of ["Home", "EU"]) {
        await openMenu(page, slot)
        assert.equal(await row(page, "Paris").getByText("No response", { exact: true }).count(), 1, `${slot}'s menu has Paris's failure`)
        await closeMenu(page)
      }
    } finally {
      await close()
    }
  })

  test("17. an answered press of another server takes the last failure's reason away, and a return to the failed server brings it back", async () => {
    owners()
    daemon.set({ preferVerdict: "failed" })
    const { page, close } = await open("")
    /** EU's menu opened by hand once the owner's write settled and the toast said the failure of `server`'s `n`th check. */
    const failedThen = async (server, n) => {
      await until(() => anyPress().filter((r) => r.path.endsWith(`/${server}`)).length === n, `${server}'s check ${n}`)
      await failedToast(page, server === "l-par" ? "Paris" : "Frankfurt").waitFor()
      await settled(page)
      await line(page, "EU").click()
    }
    try {
      await line(page, "EU").click()
      await pick(page, "Paris")
      await failedThen("l-par", 1)
      await row(page, "Paris").getByText("No response", { exact: true }).waitFor()
      await pick(page, "Frankfurt")
      await failedThen("l-fra", 1)
      await row(page, "Frankfurt").getByText("No response", { exact: true }).waitFor()
      assert.equal(await failedRow(page, "Paris"), false, "only Frankfurt's row answers")
      await pick(page, "Paris")
      await failedThen("l-par", 2)
      await row(page, "Paris").getByText("No response", { exact: true }).waitFor()
      assert.equal(await failedRow(page, "Frankfurt"), false, "only Paris's row answers")
    } finally {
      await close()
    }
  })

  test("17. a refused press, from this box or another, leaves the owner's failure standing", async () => {
    owners()
    daemon.set({ preferVerdict: "failed" })
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      await pick(page, "Paris")
      await failedToast(page, "Paris").waitFor()
      await settled(page)
      await menu(page).waitFor({ state: "detached" })
      for (const slot of ["Home", "EU"]) {
        let release
        const released = new Promise((done) => { release = done })
        await page.route((url) => url.pathname.endsWith("/preferred/l-fra"), async (route) => { await released; await stale(route) }, { times: 1 })
        await line(page, slot).click()
        await pick(page, "Frankfurt")
        await toast(page, "changed in another tab").waitFor({ state: "detached" })
        release()
        await toast(page, "changed in another tab").waitFor()
        await settled(page)
        await menu(page).waitFor({ state: "detached" })
        await openMenu(page, "EU")
        await row(page, "Paris").getByText("Failed", { exact: true }).waitFor()
        assert.equal(await row(page, "Paris").getByText("No response", { exact: true }).count(), 1, `after ${slot}'s refused press`)
        assert.equal(await failedRow(page, "Frankfurt"), false, "a refusal is no answer")
        await closeMenu(page)
      }
    } finally {
      await close()
    }
  })

  test("17. a check that fails while the reader is off the board is the toast where they are, the server and why; back on the board both boxes stand on their server and the menu opened by hand has it on its row", async () => {
    owners()
    daemon.set({ preferVerdict: "failed" })
    const { page, close } = await open("")
    try {
      for (const [n, away] of ["/servers", "/sources/aurora", "/settings"].entries()) {
        const release = await pressHeld(page)
        await toast(page, "Paris").waitFor({ state: "detached" })
        await leave(page, away)
        release()
        await answered(n + 1)
        await failedToast(page, "Paris").waitFor()
        assert.equal(await toast(page, "Paris").count(), 1, `${away}: the toast once`)
        await back(page)
        await settled(page)
        for (const slot of ["EU", "Home"]) await tile(page, slot).getByText("Amsterdam").waitFor()
        await openMenu(page, "EU")
        assert.equal(await row(page, "Paris").getByText("No response", { exact: true }).count(), 1, `${away}: Paris's row has the failure`)
        await closeMenu(page)
      }
    } finally {
      await close()
    }
  })

  test("17. a failure seen on its row stands after a round trip off the board, and goes at its minute", async () => {
    owners()
    daemon.set({ preferVerdict: "failed" })
    const { page, close } = await open("", { clock: true })
    try {
      await line(page, "EU").click()
      await pick(page, "Paris")
      await failedToast(page, "Paris").waitFor()
      await settled(page)
      await openMenu(page, "EU")
      await row(page, "Paris").getByText("No response", { exact: true }).waitFor()
      await closeMenu(page)
      await leave(page, "/servers")
      await back(page)
      await openMenu(page, "EU")
      assert.equal(await row(page, "Paris").getByText("No response", { exact: true }).count(), 1, "the round trip keeps it")
      await closeMenu(page)
      await leave(page, "/servers")
      await page.clock.fastForward(61_000)
      await back(page)
      await openMenu(page, "EU")
      assert.equal(await failedRow(page, "Paris"), false, "back after its minute, the row is the server's own")
    } finally {
      await close()
    }
  })

  test("17. a check that passes while the reader is off the board says nothing, and back on the board both boxes are on the server", async () => {
    owners()
    const { page, close } = await open("")
    try {
      const release = await pressHeld(page)
      await leave(page, "/servers")
      release()
      await answered()
      await until(async () => daemon.slot("eu").appliedServer === "l-par", "EU on Paris")
      await back(page)
      for (const slot of ["EU", "Home"]) await tile(page, slot).getByText("Paris").waitFor()
      await settled(page)
      await painted(page)
      assert.equal(await toast(page, "Paris").count(), 0, "no toast")
    } finally {
      await close()
    }
  })

  test("17. a page reloaded while a check is out never heard the press: its boxes show the daemon's view, and nothing is said of the check", async () => {
    owners()
    daemon.set({ preferVerdict: "failed" })
    const { page, close } = await open("")
    try {
      await pressHeld(page)
      await page.reload()
      await board(page).waitFor()
      for (const slot of ["EU", "Home"]) await tile(page, slot).getByText("Amsterdam").waitFor()
      await settled(page)
      await painted(page)
      assert.equal(await toast(page, "Paris").count(), 0, "no toast")
      await openMenu(page, "EU")
      assert.equal(await failedRow(page, "Paris"), false, "no failure on its row")
    } finally {
      await close()
    }
  })

  test("17. the row the slots are on stands where the daemon ranks it, marked by its check and the medium weight, and a press of it holds it there by hand", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await line(page, "EU").click()
      const ams = row(page, "Amsterdam")
      await ams.getByRole("img", { name: "In use: EU, Home" }).waitFor()
      assert.deepEqual(await menu(page).getByRole("option").locator("[data-slot=option-name]").allInnerTexts(), ["Frankfurt", "Amsterdam", "Paris"], "second in the order, where it ranks")
      assert.equal(await busy(ams), false, "it takes a press")
      assert.deepEqual(await ams.evaluate((o) => ({ current: o.dataset.current, weight: getComputedStyle(o).fontWeight, check: o.querySelector("svg.lucide-check") !== null })), { current: "true", weight: "500", check: true })
      await ams.click()
      await menu(page).waitFor({ state: "detached" })
      await until(() => presses("l-ams").length === 1, "the press holds the row in use by hand")
      assert.deepEqual(pressedFor("l-ams"), [3600], "for 1h, the length a menu opens with")
    } finally {
      await close()
    }
  })

  test("17. a pick on a failing server reopens a closed source on it, and the box's dot reads the record that heard the pass", async () => {
    owners()
    const lab = daemon.slot("lab")
    daemon.set({
      slots: new Map(daemon.slots().map((x) => [x.id, x.id === "lab" ? { ...lab, status: "failed", downReason: "confirmedDead", server: null, appliedServer: null, runtime: { ...lab.runtime, applied: { kind: "direct" } } } : x])),
      catalogue: daemon.catalogue().map((l) => (l.source === "aurora" ? { ...l, health: { ...l.health, verdict: "failed" } } : l)),
    })
    const { page, close } = await open("")
    try {
      await line(page, "Lab").click()
      await pick(page, "Paris")
      await menu(page).waitFor({ state: "detached" })
      await says(page, "Lab").getByText("Paris").waitFor()
      const dot = await tile(page, "Lab").getByRole("img").first().getAttribute("aria-label")
      assert.doesNotMatch(dot, /Offline|Not responding/, "one pass leaves the record recovering, which the view gives as succeeded")
    } finally {
      await close()
    }
  })

  test("17. a press the daemon refuses because the server failed after its check began says the server failed", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await page.route((url) => url.pathname.endsWith(`/preferred/l-par`), (route) => route.fulfill({
        status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" },
        body: JSON.stringify({ kind: "validation", reason: "failedSince", message: "That server failed after its test began." }),
      }), { times: 1 })
      await line(page, "EU").click()
      await pick(page, "Paris")
      await toast(page, "failed").waitFor()
      assert.equal((await toast(page, "failed").innerText()).replace(/\s+/g, " ").trim(), "Paris failed")
    } finally {
      await close()
    }
  })

  test("17. a press a later press or a Clear superseded is 412 stale: Changed in another tab in a toast, nothing moves, the menu stays closed, and the line takes another pick", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await page.route((url) => url.pathname.endsWith(`/preferred/l-par`), (route) => route.fulfill({
        status: 412, contentType: "application/json", headers: { "Sidegate-Revision": "1", ETag: '"1"' },
        body: JSON.stringify({ kind: "staleRevision", reason: "stale", message: "Changed by another editor.", revision: 1 }),
      }), { times: 1 })
      await line(page, "EU").click()
      await pick(page, "Paris")
      await toast(page, "changed in another tab").waitFor()
      for (const slot of ["EU", "Home"]) assert.match(await says(page, slot).innerText(), /Amsterdam/)
      for (const slot of ["EU", "Home"]) assert.equal(await line(page, slot).locator("svg.lucide-chevron-down").count(), 1)
      await menu(page).waitFor({ state: "detached" })
      await painted(page)
      assert.equal(await menu(page).count(), 0, "a refusal opens no menu")
      await line(page, "EU").click()
      assert.equal(await busy(row(page, "Paris")), false, "another pick is one row away")
      assert.equal(await row(page, "Paris").getByRole("img", { name: /Failed|Not run/ }).count(), 0, "a refusal is no Test's answer")
    } finally {
      await close()
    }
  })
})

describe("Switch for in a slot's Exit menu", () => {
  test("17. Switch for is a stock toggle group: the arrows move the keys along its holds, Space chooses one, and back in the search Enter switches for that hold", async () => {
    owners()
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).click()
      const holds = opened(page).getByRole("radiogroup", { name: "Switch for", exact: true })
      await holds.waitFor()
      const checked = () => holds.locator("[aria-checked=true]").innerText()
      await page.keyboard.type("Direct")
      await holds.getByRole("radio", { name: "Always", exact: true }).focus()
      const at = (hold) => holds.getByRole("radio", { name: hold, exact: true }).evaluate((el) => el === document.activeElement)
      await page.keyboard.press("ArrowRight")
      await until(() => at("1h"), "ArrowRight takes the keys to 1h")
      assert.equal(await checked(), "Always", "and chooses nothing")
      await page.keyboard.press("ArrowRight")
      await until(() => at("4h"), "ArrowRight again takes them to 4h")
      await page.keyboard.press("Space")
      await until(async () => (await checked()) === "4h", "Space chooses 4h")
      await opened(page).locator("[cmdk-input]").focus()
      await page.keyboard.press("Enter")
      await until(() => requests("PUT", "api/slots/eu").length === 1, "Enter switches")
      assert.deepEqual(JSON.parse(requests("PUT", "api/slots/eu")[0].body), { kind: "setExit", exit: { kind: "direct" }, duration: { seconds: 14_400 } }, "for 4 hours, not for good")
    } finally {
      await close()
    }
  })
})

describe("what a press moves, named before it", () => {
  test("17. one client with two rules on one group: the group's menu names both routes before a server is picked", async () => {
    daemon.set(seedRules(ruleList("us", "US streaming"), ruleList("community", "Community")))
    const group = { kind: "group", group: AURORA }
    const rules = [{ id: "r1", list: "us", exit: group }, { id: "r2", list: "community", exit: group }]
    const splits = new Map([["sr-tv", splitRouteView("sr-tv", 1, { name: "Home", default: { kind: "direct" }, rules }, ["tv"])]])
    daemon.set({ splitRoutes: splits, slots: new Map([["tv", slotView("tv", 1, { name: "Apple TV", exit: { kind: "split", split: "sr-tv" }, default: { kind: "direct" }, rules }, splits)]]) })
    const { page, close } = await open("")
    try {
      await tile(page, "Apple TV").locator("[data-slot=split-state]").click()
      await page.locator("[data-slot=split-route-row]").filter({ hasText: "US streaming" }).click()
      const scope = menu(page).locator("[data-slot=switch-scope]")
      await scope.waitFor()
      assert.equal(await menu(page).locator("[cmdk-group-heading] > span > span").first().textContent(), "All Aurora · Switches Apple TV (US streaming) and Apple TV (Community)")
      assert.equal(anyPress().length, 0, "named before any press")
    } finally {
      await close()
    }
  })
})
