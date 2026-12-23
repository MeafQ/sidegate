// The page end to end against the fake daemon: Settings and updates.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { ALL_CAPABILITIES } from "./fake-daemon.mjs"
import { servePage, assertRight, daemon, hoverCard, linesOf, nav, open, requests, retryAtRest, shownWords, tile, toast, toneOf, unreachable, until } from "./page-harness.mjs"

servePage()

describe("Settings", () => {
  const retention = (page, word) => page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio", { name: word, exact: true })
  const picked = async (page) => (await page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio", { checked: true }).innerText()).trim()
  const settingsSave = (page) => page.locator("button[data-control=settings]")
  const settingsRead = (page) => until(async () => (await picked(page)) === "30d", "the settings form")
  /** What a toast of Retention's Save names. */
  const RETENTION_TOAST = "Retention"
  /** A control's ground as drawn over the page, once its transitions end: its colour, how saturated and light it is, and its words'
   * contrast on it and their weight. */
  const drawn = (locator) => locator.evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().map((a) => a.finished))
    const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
    const read = (colour) => { paint.fillStyle = colour; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3) }
    const grounds = []
    for (let at = el; at; at = at.parentElement) grounds.unshift(getComputedStyle(at).backgroundColor)
    read("#fff")
    for (const ground of grounds) read(ground)
    const rgb = read("transparent")
    const lum = ([r, g, b]) => [r, g, b].map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
    const [ground, ink] = [lum(rgb), lum(read(getComputedStyle(el).color))]
    return { ground: rgb.join(","), chroma: (Math.max(...rgb) - Math.min(...rgb)) / 255, lum: ground, ratio: (Math.max(ground, ink) + 0.05) / (Math.min(ground, ink) + 0.05), weight: getComputedStyle(el).fontWeight }
  })

  test("17. an earlier key's refusal that arrives after another key was typed is a toast, and the typed key stays saveable", async () => {
    daemon.set({ unifiKeyAnswer: "keyRefused" })
    const { page, close } = await open("settings", { clock: true })
    try {
      const part = page.locator("#unifi")
      const field = part.getByLabel("API key", { exact: true })
      const save = part.getByRole("button", { name: "Save", exact: true })
      let cut = true
      await page.route("**/api/unifi/key", (r) => (cut ? r.abort() : r.continue()))
      await field.fill("k3y-one")
      await save.click()
      await page.clock.fastForward(31_000)
      const said = part.locator(":has(> #unifi-key-no-answer)")
      await said.waitFor()
      assert.equal(await toast(page, "timed out").count(), 0, "the field's line says it, and no toast does")
      await until(async () => (await field.getAttribute("readonly")) === null, "the field the reader's again")
      await field.fill("k3y-two")
      cut = false
      await said.getByRole("button", { name: "Retry" }).click()
      await until(() => requests("PUT", "api/unifi/key").some((r) => r.status === 422), "the daemon refuses the first key")
      const refused = page.locator("[data-sonner-toast]").filter({ hasText: /^API key/ }).filter({ hasNotText: "timed out" })
      await refused.waitFor()
      assert.ok(!(await refused.innerText()).includes("k3y"), "the toast names no key")
      assert.equal(await field.inputValue(), "k3y-two")
      assert.equal(await field.getAttribute("aria-invalid"), null, "the typed key isn't the refused one")
      assert.equal(await save.isEnabled(), true)
    } finally {
      await close()
    }
  })

  /** Key `k3y-one` gets no answer, the field unlocks, `between` runs, then `k3y-two` is typed and the first key's Retry under the
   * field is pressed, which UniFi `answer`s. Returns the field, its Save and the toast that refusal is. */
  async function earlierKeyRetried(page, answer, between = async () => {}) {
    const part = () => page.locator("#unifi")
    let cut = true
    await page.route("**/api/unifi/key", (r) => (cut ? r.abort() : r.continue()))
    await part().getByLabel("API key", { exact: true }).fill("k3y-one")
    await part().getByRole("button", { name: "Save", exact: true }).click()
    await page.clock.fastForward(31_000)
    const said = part().locator(":has(> #unifi-key-no-answer)")
    await said.waitFor()
    await until(async () => (await part().getByLabel("API key", { exact: true }).getAttribute("readonly")) === null, "the field the reader's again")
    await between()
    await part().getByLabel("API key", { exact: true }).fill("k3y-two")
    daemon.set({ unifiKeyAnswer: answer })
    cut = false
    await said.getByRole("button", { name: "Retry" }).click()
    await until(() => requests("PUT", "api/unifi/key").some((r) => r.status === 422), "the daemon refuses the first key")
    const refused = page.locator("[data-sonner-toast]").filter({ hasText: /^API key/ }).filter({ hasNotText: "timed out" })
    return { field: part().getByLabel("API key", { exact: true }), save: part().getByRole("button", { name: "Save", exact: true }), refused, line: part().locator("[data-slot=field-error]") }
  }

  test("17. an earlier key's refusal after Settings were left and opened again, another key typed, is a toast, and the typed key stays saveable", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      const { field, save, refused, line } = await earlierKeyRetried(page, "keyRefused", async () => {
        await nav(page).getByRole("link", { name: /All servers/ }).click()
        await page.waitForURL(/\/servers$/)
        await nav(page).getByRole("link", { name: "Settings" }).click()
        await page.waitForURL(/\/settings$/)
      })
      await refused.waitFor()
      assert.ok(!(await refused.innerText()).includes("k3y"), "the toast names no key")
      assert.equal(await field.inputValue(), "k3y-two")
      assert.equal(await field.getAttribute("aria-invalid"), null, "the typed key isn't the refused one")
      assert.equal(await line.count(), 0)
      assert.equal(await save.isEnabled(), true)
    } finally {
      await close()
    }
  })

  test("17. UniFi's silence over an earlier key, sent after another was typed, is a toast and no amber line under the key typed", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      const { field, save, refused, line } = await earlierKeyRetried(page, "notAnswering")
      await refused.waitFor()
      assert.ok(!(await refused.innerText()).includes("k3y"), "the toast names no key")
      assert.equal(await field.inputValue(), "k3y-two")
      assert.equal(await line.count(), 0, "no line under a key that wasn't sent")
      assert.equal(await save.isEnabled(), true)
    } finally {
      await close()
    }
  })

  for (const answer of ["keyRefused", "notAnswering"]) {
    test(`17. a key's ${answer} the view must catch up on, Settings left meanwhile, is a toast, and Settings opened again show no line`, async () => {
      daemon.set({ unifiKeyAnswer: answer })
      const { page, close } = await open("settings")
      try {
        const part = page.locator("#unifi")
        await part.getByLabel("API key", { exact: true }).fill("k3y-one")
        const release = daemon.holdReads("api/state")
        daemon.changeSlot("eu", { name: "EU 2" }, { announce: false })
        const readsBefore = requests("GET", "api/state").length
        await part.getByRole("button", { name: "Save", exact: true }).click()
        await until(() => requests("PUT", "api/unifi/key").some((r) => r.status === 422), "UniFi's answer, at a revision the view hasn't reached")
        await until(() => requests("GET", "api/state").length > readsBefore, "the catch-up state read")
        assert.equal(await part.getByRole("button", { name: "Save", exact: true }).getAttribute("aria-busy"), "true", "the field waits for the view")
        await nav(page).getByRole("link", { name: /All servers/ }).click()
        await page.waitForURL(/\/servers$/)
        await part.waitFor({ state: "detached" })
        release()
        const said = page.locator("[data-sonner-toast]").filter({ hasText: /^API key/ })
        await said.waitFor()
        assert.ok(!(await said.innerText()).includes("k3y"), "the toast names no key")
        await nav(page).getByRole("link", { name: "Settings" }).click()
        await page.waitForURL(/\/settings$/)
        await part.getByLabel("API key", { exact: true }).waitFor()
        assert.equal(await part.locator("[data-slot=field-error]").count(), 0, "no line under a field that holds no key")
        assert.equal(await part.getByLabel("API key", { exact: true }).inputValue(), "")
      } finally {
        await close()
      }
    })
  }

  test("the UniFi key's Remove asks first, saying what VPN Clients keep, and takes the key, its button gone and the keys at the field", async () => {
    const { page, close } = await open("settings")
    try {
      const part = page.locator("#unifi")
      const field = part.getByLabel("API key", { exact: true })
      const remove = part.getByRole("button", { name: "Remove API key" })
      await remove.click()
      const ask = page.getByRole("alertdialog", { name: "Remove API key?" })
      assert.match(await ask.innerText(), /VPN Clients keep working/)
      await ask.getByRole("button", { name: "Cancel" }).click()
      await ask.waitFor({ state: "detached" })
      assert.equal(await remove.evaluate((el) => el === document.activeElement), true, "Cancel gives the keys back")
      assert.equal(requests("DELETE", "api/unifi/key").length, 0)

      const reveal = part.getByRole("button", { name: "Show API key" })
      await field.fill("k3y-next")
      await reveal.waitFor()
      assert.equal(await remove.count(), 0, "a typed key's reveal takes Remove's place")
      await field.fill("")
      await remove.waitFor()
      assert.equal(await reveal.count(), 0)
      await field.press("Enter")
      assert.equal(await ask.count(), 0, "Enter in the empty field presses nothing")

      await remove.click()
      await ask.getByRole("button", { name: "Remove", exact: true }).click()
      await ask.waitFor({ state: "detached" })
      await remove.waitFor({ state: "detached" })
      assert.equal(await field.getAttribute("placeholder"), null, "no dots stand for a key that is gone")
      assert.equal(await field.evaluate((el) => el === document.activeElement), true)
      assert.deepEqual(requests("DELETE", "api/unifi/key").map((r) => r.status), [200])
      assert.equal(await toast(page, "").count(), 0, "a removal that landed says nothing")
    } finally {
      await close()
    }
  })

  test("the UniFi key's Remove says nothing of VPN Clients with none, and a refused one is its toast, the key kept", async () => {
    daemon.set({ slots: new Map(), storageFault: { kind: "readOnly", since: "2026-12-01T00:00:00Z" } })
    const { page, close } = await open("settings")
    try {
      const remove = page.locator("#unifi").getByRole("button", { name: "Remove API key" })
      await remove.click()
      const ask = page.getByRole("alertdialog", { name: "Remove API key?" })
      assert.doesNotMatch(await ask.innerText(), /VPN Clients/)
      await ask.getByRole("button", { name: "Remove", exact: true }).click()
      await toast(page, "API key gateway storage not writable").waitFor()
      await ask.waitFor({ state: "detached" })
      assert.equal(await remove.isEnabled(), true)
    } finally {
      await close()
    }
  })

  test("17. a save with no answer for 30 s ends with Request timed out and its Retry under Retention and no toast, the form editable again, and Retry sends the same save under its key, keeping what was picked since", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      await settingsRead(page)
      let down = true
      await page.route("**/api/settings", (r) => (r.request().method() === "PUT" && down ? r.abort() : r.continue()))
      await retention(page, "90d").click()
      await settingsSave(page).click()
      assert.equal(await settingsSave(page).getAttribute("aria-busy"), "true", "Save is Pending")
      assert.equal(await retention(page, "7d").isDisabled(), true, "the form takes no pick while it is out")
      await page.clock.fastForward(31_000)
      await page.getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await toast(page, "timed out").count(), 0, "Retention says it, and no toast does")
      await retention(page, "7d").click()
      down = false
      await page.getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => daemon.settings().analyticsRetentionDays === 90, "Retry lands the save, without what was picked since")
      assert.equal(new Set(requests("PUT", "api/settings").map((r) => r.idempotencyKey)).size, 1, "under the key every attempt had")
      await until(async () => (await settingsSave(page).isEnabled()) && (await picked(page)) === "7d", "what was picked since stays, to be saved")
    } finally {
      await close()
    }
  })

  test("17. Retention left after its Save's no answer is its toast, and finds its pick and Request timed out when Settings open again; left after a 429 it is what is stored", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      await settingsRead(page)
      let answer = "none"
      await page.route("**/api/settings", (r) => (r.request().method() !== "PUT" ? r.continue() : answer === "none" ? r.abort()
        : r.fulfill({ status: 429, contentType: "text/html", body: "<h1>429 Too Many Requests</h1>" })))
      await retention(page, "90d").click()
      await settingsSave(page).click()
      await page.clock.fastForward(31_000)
      await page.getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await toast(page, "timed out").count(), 0, "no toast while Settings say it")
      await nav(page).getByRole("link", { name: "Events" }).click()
      await page.waitForURL(/\/events$/)
      const said = toast(page, "timed out")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), `${RETENTION_TOAST} timed out Retry`, "Settings left, the toast says it")
      await page.clock.fastForward(1_000)
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await until(async () => (await picked(page)) === "90d", "the pick kept")
      await page.getByText("Request timed out", { exact: true }).waitFor()
      await until(async () => (await toast(page, "timed out").count()) === 0, "returning to Settings dismisses the duplicate toast")
      assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 1, "only the inline Retry shows")

      await retention(page, "7d").click()
      answer = "429"
      await settingsSave(page).click()
      await toast(page, "HTTP 429").waitFor()
      await nav(page).getByRole("link", { name: "Events" }).click()
      await page.getByRole("alertdialog", { name: "Discard changes?" }).getByRole("button", { name: "Discard", exact: true }).click()
      await page.waitForURL(/\/events$/)
      await page.clock.fastForward(1_000)
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await until(async () => (await picked(page)) === "30d", "a 429 reached nothing, so leaving drops the pick")
    } finally {
      await close()
    }
  })

  test("17. on a phone Check for updates' words tick its box, and nothing of Settings runs off the side", async () => {
    const { page, close } = await open("settings", { width: 360, touch: true })
    try {
      await settingsRead(page)
      const words = page.locator("[data-slot=main] label", { hasText: "Automatic checks" })
      const box = page.getByRole("switch", { name: "Automatic checks" })
      const was = await box.isChecked()
      await words.tap()
      await until(async () => (await box.isChecked()) !== was, "a tap on the words ticks the box")
      await box.tap()
      await until(async () => (await box.isChecked()) === was, "a tap on the box ticks it back")
      const labelBox = await words.boundingBox()
      const cardBox = await words.locator("xpath=ancestor::*[@data-slot='card']").boundingBox()
      assert.ok(labelBox.width < cardBox.width * 0.7, "Check for updates label does not stretch across empty card space")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "nothing runs off the side")
    } finally {
      await close()
    }
  })

  test("17. Retention sits beside the Save a pick brings, as tall as it and on its line, its pick drawn in the foreground's solid ink in either theme", async () => {
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("settings", { theme })
      try {
        await settingsRead(page)
        await retention(page, "7d").click()
        const choices = await page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))
        const save = await settingsSave(page).evaluate((el) => el.getBoundingClientRect().toJSON())
        assert.equal(choices.length, 4)
        assert.ok(choices.every((c) => c.height === save.height && c.top === save.top), "as tall as Save, on its line")
        await page.mouse.move(0, 0)
        const ground = await retention(page, "7d").evaluate(async (el) => {
          await Promise.allSettled(el.getAnimations().map((a) => a.finished))
          const probe = document.createElement("span")
          probe.style.backgroundColor = "var(--foreground)"
          document.body.append(probe)
          const want = getComputedStyle(probe).backgroundColor
          probe.remove()
          return getComputedStyle(el).backgroundColor === want
        })
        assert.equal(ground, true, `${theme}: the pick's ground is the foreground`)
        const pick = await drawn(retention(page, "7d"))
        assert.ok(pick.ratio >= 4.5, `${theme}: the pick's words read ${pick.ratio.toFixed(2)}:1`)
      } finally {
        await close()
      }
    }
  })

  test("17. each Retention choice says its word once, to a reader and in the page's text, and a pick moves no choice", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      const radios = page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio")
      const said = async () => radios.evaluateAll((els) => els.map((el) => [el.textContent, el.innerText.trim()]))
      const names = async () => (await page.getByRole("radiogroup", { name: "Retention" }).ariaSnapshot()).match(/radio "[^"]*"/g)
      const WORDS = ["7d", "30d", "90d", "1y"]
      assert.deepEqual(await said(), WORDS.map((w) => [w, w]), "each word once in the page's text")
      assert.deepEqual(await names(), WORDS.map((w) => `radio "${w}"`), "each word once to a reader")
      const boxes = () => radios.evaluateAll((els) => els.map((el) => { const r = el.getBoundingClientRect(); return [r.left, r.width] }))
      const before = await boxes()
      for (const word of WORDS) {
        await retention(page, word).click()
        await until(async () => (await picked(page)) === word, `${word} is picked`)
        assert.deepEqual(await boxes(), before, `picking ${word} moves no choice`)
      }
    } finally {
      await close()
    }
  })

  test("17. About has no Revision line", async () => {
    const { page, close } = await open("settings")
    try {
      await page.getByText("Xray", { exact: true }).waitFor()
      assert.equal(await page.getByText("Revision", { exact: true }).count(), 0)
    } finally {
      await close()
    }
  })

  test("17. About names sidegate's version as the build says it, a release's tag or a checkout's, and a failed read of it is a quiet dash with no card of its own", async () => {
    const about = (page) => page.locator("main [data-slot=card]").filter({ has: page.getByText("About", { exact: true }) })
    for (const version of ["v0.1.0", "dev-7990743"]) {
      daemon.set({ version, release: version === "v0.1.0" ? "0123456789ab" : null })
      const { page, close } = await open("settings")
      try {
        const shown = about(page).getByText(version, { exact: true })
        await shown.waitFor()
        assert.equal(await shownWords(about(page)), `About sidegate ${version} Xray v26.10.31`)
        assert.equal(await toneOf(shown), "plain")
      } finally {
        await close()
      }
    }
    daemon.set({ version: "v0.1.0", release: "0123456789ab", readFails: { "api/update": 1 } })
    const { page, close } = await open("settings", { noCheck: true })
    try {
      const dash = about(page).getByText("Version unavailable", { exact: true })
      await dash.waitFor({ state: "attached" })
      assert.equal(await toneOf(dash.locator("..")), "muted")
      assert.equal(await about(page).getByRole("button", { name: /^Version: / }).count(), 0, "no failed mark's button")
      await page.reload()
      await about(page).getByText("v0.1.0", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. About draws the Xray that runs in the same ink whether or not it is the release's, and an older one's release muted", async () => {
    const inks = {}
    for (const running of ["26.10.31", "25.12.8"]) {
      daemon.set({ core: { version: "26.10.31", running } })
      const { page, close } = await open("settings")
      try {
        const about = page.locator("main [data-slot=card]").filter({ has: page.getByText("About", { exact: true }) })
        const runs = about.getByText(`v${running}`).last()
        await runs.waitFor()
        inks[running] = await toneOf(runs)
        if (running !== "26.10.31") {
          assert.equal(await toneOf(about.getByText("v26.10.31").last()), "muted", "the release's version, known and not in effect")
          assert.equal(await shownWords(runs.locator("..")), "v25.12.8 v26.10.31")
          assert.equal((await runs.locator("..").textContent()).replace(/\s+/g, " "), "Running v25.12.8, the release ships v26.10.31")
        }
      } finally {
        await close()
      }
    }
    assert.deepEqual(inks, { "26.10.31": "plain", "25.12.8": "plain" })
  })

  test("17. Discard and Save stand only while Retention's pick differs from what is stored, Discard before Save, and Discard takes it back", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      const discard = page.getByRole("button", { name: "Discard", exact: true })
      assert.deepEqual([await discard.count(), await settingsSave(page).count()], [0, 0], "nothing to take back or save")
      const group = await page.getByRole("radiogroup", { name: "Retention" }).boundingBox()
      await retention(page, "7d").click()
      await discard.waitFor()
      assert.equal(await discard.getAttribute("data-variant"), "outline")
      const [save, after] = [await settingsSave(page).boundingBox(), await discard.boundingBox()]
      assert.equal(Math.round(save.y), Math.round(after.y), "Discard and Save on one line")
      assert.ok(Math.abs(save.y + save.height / 2 - (group.y + group.height / 2)) <= 1, "beside the choices")
      assert.ok(after.x < save.x, "Discard before Save, as every editor orders them")
      await discard.click()
      await until(async () => (await picked(page)) === "30d", "Discard takes the pick back")
      assert.deepEqual([await discard.count(), await settingsSave(page).count()], [0, 0], "and both go")
    } finally {
      await close()
    }
  })

  test("17. lowering Retention warns before Save, slow Save shows Still saving…, and landing returns focus to the chosen radio", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      await settingsRead(page)
      await retention(page, "90d").click()
      assert.equal(await page.getByText(/Saving deletes analytics older than/).count(), 0, "raising shows no deletion warning")
      await retention(page, "7d").click()
      await page.getByText("Saving deletes analytics older than 7d.", { exact: true }).waitFor()
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/settings", async (r) => {
        if (r.request().method() === "PUT") await held
        await r.continue()
      })
      await settingsSave(page).click()
      await page.clock.fastForward(1_200)
      await page.getByText("Still saving…", { exact: true }).waitFor()
      release()
      await until(async () => (await settingsSave(page).count()) === 0 && (await page.getByText(/Saving deletes analytics/).count()) === 0, "landed, Save gone and warning cleared")
      await until(() => retention(page, "7d").evaluate((el) => el === document.activeElement), "focus returns to the chosen radio after Save lands")
    } finally {
      await close()
    }
  })

  test("API key field is masked by default with a reveal toggle and Discard+Save", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      const part = page.locator("#unifi")
      const field = page.locator("#unifi-key")
      assert.equal(await field.getAttribute("type"), "password", "masked by default")
      assert.equal(await part.getByRole("button", { name: /^(Show|Hide) API key$/ }).count(), 0, "no reveal toggle while empty")
      assert.equal(await part.getByRole("button", { name: "Discard", exact: true }).count(), 0, "no Discard while empty")
      await field.fill("secret-key-123")
      assert.equal(await field.getAttribute("type"), "password", "still masked after typing")
      const show = part.getByRole("button", { name: "Show API key", exact: true })
      await show.click()
      assert.equal(await field.getAttribute("type"), "text", "reveal shows plain text")
      const hide = part.getByRole("button", { name: "Hide API key", exact: true })
      await hide.click()
      assert.equal(await field.getAttribute("type"), "password", "hide re-masks text")
      const discard = part.getByRole("button", { name: "Discard", exact: true })
      assert.equal(await discard.isVisible(), true, "Discard shown alongside Save")
      assert.equal(await part.getByRole("button", { name: "Save", exact: true }).isVisible(), true, "Save shown alongside Discard")
      await discard.click()
      assert.equal(await field.inputValue(), "", "Discard empties the field")
      assert.equal(await part.getByRole("button", { name: /^(Show|Hide) API key$/ }).count(), 0, "reveal toggle hides after Discard")
      assert.equal(await part.getByRole("button", { name: "Discard", exact: true }).count(), 0, "Discard hides after clearing")
      await until(() => field.evaluate((el) => el === document.activeElement), "Discard returns focus to API key field")
      await field.fill("saved-secret-key")
      await part.getByRole("button", { name: "Show API key", exact: true }).click()
      assert.equal(await field.getAttribute("type"), "text", "revealed before Save")
      await part.getByRole("button", { name: "Save", exact: true }).click()
      await until(async () => (await field.inputValue()) === "", "Save lands and empties the field")
      await field.fill("next-key")
      assert.equal(await field.getAttribute("type"), "password", "reveal resets to masked after Save")
    } finally {
      await close()
    }
  })

  test("the API key's and Release candidates' cards open to the right of their icons, clear of the controls under them", async () => {
    const { page, close } = await open("settings", { width: 1280 })
    try {
      const help = page.locator("main button:has(svg.lucide-info)")
      await help.nth(1).waitFor()
      assert.equal(await help.count(), 2)
      for (const [i, words] of [/^Adds device names/, /^Offers test builds/].entries()) {
        const shown = await hoverCard(page, help.nth(i))
        assert.match(await shown.card.innerText(), words)
        assertRight(shown, shown.at.x + shown.at.width, String(words))
      }
    } finally {
      await close()
    }
  })

  test("on a narrow screen those cards never turn back over their labels: under the icon without room on its right, no wider than the room with it", async () => {
    const { page, close } = await open("settings", { width: 800, locale: "ru-RU" })
    try {
      const help = page.locator("main button:has(svg.lucide-info)")
      await help.nth(1).waitFor()
      const key = await hoverCard(page, help.nth(0))
      assert.ok(Math.abs(key.box.y - key.at.y - key.at.height - 4) <= 1 && key.box.x + key.box.width <= 785, `the API key's card is under its icon, on the screen: ${JSON.stringify({ at: key.at, box: key.box })}`)
      const candidates = await hoverCard(page, help.nth(1))
      assertRight(candidates, candidates.at.x + candidates.at.width, "Release candidates")
      assert.ok(candidates.box.width < 320 && candidates.box.x + candidates.box.width <= 785, `narrowed to its room: ${JSON.stringify(candidates.box)}`)
    } finally {
      await close()
    }
  })

  test("a missing key without saved VPN Clients is quiet and its help follows the console's capabilities", async () => {
    daemon.set({ slots: new Map(), unifiTrouble: "noKey" })
    const { page, close } = await open("settings")
    try {
      const part = page.locator("#unifi")
      const about = part.locator("[data-slot=unifi-about]")
      const help = part.locator("#unifi-key-help")
      const status = part.getByText("No API key", { exact: true })
      assert.match(await status.getAttribute("class"), /text-muted-foreground/)
      assert.match(await part.locator("svg.lucide-router").getAttribute("class"), /text-muted-foreground\/40/)
      assert.equal(await page.locator("header [data-slot=unifi-cue]").count(), 0)
      assert.match(await about.innerText(), /Required only for WireGuard VPN Clients/)
      assert.equal(await help.innerText(), "Generate in UniFi Network under Settings → Control Plane → Integrations.")
      assert.deepEqual([await toneOf(help), await toneOf(help.getByText("Settings → Control Plane → Integrations", { exact: true }))], ["muted", "plain"])
      await about.getByRole("button").click()
      await page.locator("[role=tooltip]").getByText("Adds device names in Traffic, UniFi client picking and names for VLANs without DHCP.").waitFor()
      await page.keyboard.press("Escape")
      daemon.setCapabilities({ ...ALL_CAPABILITIES, vpnClient: { supported: false, missing: ["wireguard"] } })
      await until(async () => !(await about.innerText()).includes("WireGuard"), "unsupported VPN Client omitted")
      assert.match(await about.innerText(), /Optional on this console/)
      daemon.setCapabilities({ ...ALL_CAPABILITIES, vpnClient: { supported: false, indeterminate: true } })
      await until(async () => (await about.innerText()).includes("WireGuard"), "inconclusive probe keeps VPN Client help")
    } finally { await close() }
  })

  test("17. arriving at Settings#unifi with no key focuses the API key field, and a landed key keeps focus on it", async () => {
    daemon.set({ unifiTrouble: "noKey" })
    const { page, close } = await open("")
    try {
      await page.getByRole("button", { name: "UniFi: No API key" }).click()
      await page.getByRole("dialog", { name: "UniFi: No API key" }).getByRole("link", { name: "Settings", exact: true }).click()
      await page.waitForURL(/\/settings#unifi$/)
      const field = page.locator("#unifi-key")
      await until(() => field.evaluate((el) => el === document.activeElement), "API key field focused on arrival")
      await field.fill("fresh-valid-key")
      await page.locator("#unifi").getByRole("button", { name: "Save", exact: true }).click()
      await until(async () => (await field.inputValue()) === "", "key landed")
      await until(() => field.evaluate((el) => el === document.activeElement), "focus returns to API key field after landing")
    } finally {
      await close()
    }
  })

  test("17. API key Save keeps focus in flight and returns it to the field on 422 refusal; inline Retry keeps focus off body when Save is hidden", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      await settingsRead(page)
      const field = page.locator("#unifi-key")
      const saveKey = page.locator("#unifi").getByRole("button", { name: "Save", exact: true })
      let release
      const held = new Promise((r) => { release = r })
      let mode = "refuse"
      await page.route("**/api/unifi/key", async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        if (mode === "refuse") {
          await held
          const { revision } = await (await fetch(daemon.url + "api/state")).json()
          return r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": String(revision) }, body: JSON.stringify({ kind: "validation", reason: "keyRefused", message: "Key refused." }) })
        }
        if (mode === "drop") return r.abort()
        return r.continue()
      })
      await field.fill("bad-key")
      await saveKey.focus()
      await page.keyboard.press("Enter")
      await until(async () => (await saveKey.getAttribute("aria-disabled")) === "true", "API key Save stays focusable in flight")
      assert.equal(await saveKey.evaluate((el) => el === document.activeElement), true, "focus stays on Save in flight")
      release()
      await page.getByText("Key refused", { exact: true }).waitFor()
      await until(() => field.evaluate((el) => el === document.activeElement), "422 refusal returns focus to #unifi-key")

      // Cleared field hides Save; pressing inline Retry by keyboard keeps focus on #unifi-key (never body).
      mode = "drop"
      await field.fill("good-key")
      await saveKey.click()
      await page.clock.fastForward(31_000)
      await page.locator("#unifi").getByText("Request timed out", { exact: true }).waitFor()
      await field.fill("")
      assert.equal(await saveKey.count(), 0, "Save hidden after clearing field")
      mode = "pass"
      const retryKey = page.locator("#unifi").getByRole("button", { name: "Retry" })
      await retryKey.focus()
      await page.keyboard.press("Enter")
      assert.equal(await field.evaluate((el) => el === document.activeElement), true, "cleared-field Retry focuses #unifi-key in flight")
      await until(async () => (await page.locator("#unifi").getByText("Request timed out", { exact: true }).count()) === 0, "Retry landed")
      assert.equal(await field.evaluate((el) => el === document.activeElement), true, "focus remains on #unifi-key after Retry lands")

      // Retention picked back to stored value hides Save; keyboard Retry moves focus to Save in flight (never body).
      let retDrop = true
      await page.route("**/api/settings", (r) => (r.request().method() === "PUT" && retDrop ? r.abort() : r.continue()))
      await retention(page, "90d").click()
      await settingsSave(page).click()
      await page.clock.fastForward(31_000)
      await page.getByText("Request timed out", { exact: true }).waitFor()
      await retention(page, "30d").click()
      assert.equal(await settingsSave(page).count(), 0, "Save hidden when pick matches stored")
      retDrop = false
      const retryRet = page.getByRole("button", { name: "Retry" })
      await retryRet.focus()
      await page.keyboard.press("Enter")
      assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY", "Retention Retry keeps focus off body")
      await until(async () => (await page.getByText("Request timed out", { exact: true }).count()) === 0, "Retention Retry landed")
      assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY", "focus stays off body after Retention Retry lands")
    } finally {
      await close()
    }
  })

  test("17. Retention is a radio group: an arrow key moves the focus along it, and Space or Enter picks the focused choice", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      const focused = () => page.evaluate(() => document.activeElement?.innerText?.trim())
      await retention(page, "30d").focus()
      await page.keyboard.press("ArrowRight")
      await until(async () => (await focused()) === "90d", "ArrowRight moves the focus to 90d")
      assert.equal(await picked(page), "30d", "an arrow picks nothing")
      await page.keyboard.press("Space")
      await until(async () => (await picked(page)) === "90d", "Space picks 90d")
      await page.keyboard.press("End")
      await until(async () => (await focused()) === "1y", "End moves the focus to the last")
      await page.keyboard.press("Enter")
      await until(async () => (await picked(page)) === "1y", "Enter picks 1y")
      assert.equal(await settingsSave(page).isDisabled(), false, "a pick to save")
    } finally {
      await close()
    }
  })

  test("17. on a phone Retention's Save is on a line of its own under the choices, at its start, and Discard comes before it on that line", async () => {
    const { page, close } = await open("settings", { width: 360, touch: true })
    try {
      await settingsRead(page)
      const group = page.getByRole("radiogroup", { name: "Retention" })
      const box = async (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom } })
      await retention(page, "7d").click()
      const discard = page.getByRole("button", { name: "Discard", exact: true })
      await discard.waitFor()
      const [choices, rest] = [await box(group), await box(discard)]
      assert.ok(rest.y >= choices.bottom + 8, `Discard and Save are 8 px or more under the choices: ${rest.y - choices.bottom}`)
      const [before, saved] = [await box(discard), await box(settingsSave(page))]
      assert.equal(Math.round(before.x), Math.round(choices.x), "Discard starts the line where the choices do")
      assert.ok(saved.x >= before.right + 8 && Math.round(saved.y) === Math.round(before.y), "Save after Discard on its line")
    } finally {
      await close()
    }
  })

  test("17. Retention's Discard gives the keys to the choice it took the pick back to", async () => {
    for (const width of [1280, 360]) {
      const { page, close } = await open("settings", { width, touch: width < 640 })
      try {
        await settingsRead(page)
        await retention(page, "90d").click()
        await page.getByRole("button", { name: "Discard", exact: true }).click()
        await until(async () => (await picked(page)) === "30d", "the pick is back")
        const focused = await page.evaluate(() => [document.activeElement?.getAttribute("role"), document.activeElement?.getAttribute("aria-checked"), document.activeElement?.innerText.trim()])
        assert.deepEqual(focused, ["radio", "true", "30d"], `${width} px`)
      } finally {
        await close()
      }
    }
  })

  const leaveAsk = (page) => page.getByRole("alertdialog", { name: "Discard changes?" })
  const focusOffBody = (page) => page.evaluate(() => document.activeElement !== null && document.activeElement !== document.body && document.activeElement.isConnected)
  const isFocused = (locator) => locator.evaluate((el) => el === document.activeElement)

  test("17. a key typed asks before Settings are left: Keep editing keeps it with the keys in its field, Discard leaves and drops it", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      const field = page.locator("#unifi-key")
      await field.fill("k3y-typed")
      await nav(page).getByRole("link", { name: "Events" }).click()
      await leaveAsk(page).getByRole("button", { name: "Keep editing" }).click()
      await leaveAsk(page).waitFor({ state: "detached" })
      assert.match(page.url(), /\/settings$/)
      assert.equal(await field.inputValue(), "k3y-typed")
      await until(() => isFocused(field), "the keys back in the API key field")
      await nav(page).getByRole("link", { name: "Events" }).click()
      await leaveAsk(page).getByRole("button", { name: "Discard", exact: true }).click()
      await page.waitForURL(/\/events$/)
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await page.waitForURL(/\/settings$/)
      assert.equal(await page.locator("#unifi-key").inputValue(), "", "the draft dropped")
      assert.equal(requests("PUT", "api/unifi/key").length, 0, "nothing sent")
    } finally {
      await close()
    }
  })

  test("17. a Retention pick not saved asks before Settings are left: Keep editing keeps it with the keys on it, Discard leaves and drops it", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      await retention(page, "90d").click()
      await nav(page).getByRole("link", { name: "Events" }).click()
      await leaveAsk(page).getByRole("button", { name: "Keep editing" }).click()
      await leaveAsk(page).waitFor({ state: "detached" })
      assert.match(page.url(), /\/settings$/)
      assert.equal(await picked(page), "90d")
      await until(() => isFocused(retention(page, "90d")), "the keys back on the checked choice")
      await nav(page).getByRole("link", { name: "Events" }).click()
      await leaveAsk(page).getByRole("button", { name: "Discard", exact: true }).click()
      await page.waitForURL(/\/events$/)
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await until(async () => (await picked(page).catch(() => null)) === "30d", "the pick dropped")
      assert.equal(requests("PUT", "api/settings").length, 0, "nothing sent")
    } finally {
      await close()
    }
  })

  test("17. Settings are left without asking while a key or a Retention pick is out, and after a key's save got no answer", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      await settingsRead(page)
      let release
      const held = new Promise((done) => { release = done })
      let key = "hold"
      await page.route("**/api/unifi/key", async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        if (key === "drop") return r.abort()
        await held
        return r.continue()
      })
      await page.route("**/api/settings", async (r) => {
        if (r.request().method() === "PUT") await held
        return r.continue()
      })
      const goAndBack = async (what) => {
        await nav(page).getByRole("link", { name: "Events" }).click()
        await page.waitForURL(/\/events$/)
        assert.equal(await leaveAsk(page).count(), 0, what)
        await nav(page).getByRole("link", { name: "Settings" }).click()
        await page.waitForURL(/\/settings$/)
        await page.locator("#unifi-key").waitFor()
      }

      await page.locator("#unifi-key").fill("k3y-out")
      await page.locator("#unifi").getByRole("button", { name: "Save", exact: true }).click()
      await until(async () => (await page.locator("#unifi").getByRole("button", { name: "Save", exact: true }).getAttribute("aria-busy")) === "true", "the key out")
      await retention(page, "90d").click()
      await settingsSave(page).click()
      await until(async () => (await settingsSave(page).getAttribute("aria-busy")) === "true", "the pick out")
      await goAndBack("a key and a pick out leave without asking")
      release()
      await until(async () => (await picked(page)) === "90d", "the pick landed")

      key = "drop"
      await page.locator("#unifi-key").fill("k3y-lost")
      await page.locator("#unifi").getByRole("button", { name: "Save", exact: true }).click()
      await page.clock.fastForward(31_000)
      await page.locator("#unifi").getByText("Request timed out", { exact: true }).waitFor()
      await nav(page).getByRole("link", { name: "Events" }).click()
      await page.waitForURL(/\/events$/)
      assert.equal(await leaveAsk(page).count(), 0, "a key with no answer leaves without asking, its toast taking it on")
      await toast(page, "timed out").waitFor()
    } finally {
      await close()
    }
  })

  test("17. Enter in the API key field saves it once while Save would, and nothing while it is empty, out or refused, the keys staying in the field", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      const field = page.locator("#unifi-key")
      let sent = 0
      let release
      let held = new Promise((done) => { release = done })
      let answer = "pass"
      await page.route("**/api/unifi/key", async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        sent++
        await held
        if (answer === "refuse") {
          const { revision } = await (await fetch(daemon.url + "api/state")).json()
          return r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": String(revision) }, body: JSON.stringify({ kind: "validation", reason: "keyRefused", message: "Key refused." }) })
        }
        return r.continue()
      })
      await field.focus()
      await page.keyboard.press("Enter")
      await field.fill("   ")
      await page.keyboard.press("Enter")
      await page.waitForTimeout(300)
      assert.equal(sent, 0, "an empty or blank field sends nothing")

      await field.fill("k3y-good")
      await page.keyboard.press("Enter")
      await until(() => sent === 1, "Enter saves")
      await until(async () => (await field.getAttribute("readonly")) !== null, "the key out")
      await page.keyboard.press("Enter")
      await page.waitForTimeout(300)
      assert.equal(sent, 1, "Enter while the key is out sends nothing more")
      assert.equal(await isFocused(field), true, "the keys stay in the field while the key is out")
      release()
      await until(async () => (await field.inputValue()) === "", "the key landed")
      assert.equal(await isFocused(field), true, "the keys stay in the field as the key lands")

      answer = "refuse"
      held = new Promise((done) => { release = done })
      await field.fill("bad-key")
      await page.keyboard.press("Enter")
      await until(() => sent === 2, "Enter saves the next key")
      release()
      await page.locator("#unifi").getByText("Key refused", { exact: true }).waitFor()
      await page.keyboard.press("Enter")
      await page.waitForTimeout(300)
      assert.equal(sent, 2, "Enter over the key refused sends nothing")
      assert.equal(await isFocused(field), true, "the keys stay in the field after the refusal")
    } finally {
      await close()
    }
  })

  test("17. a failed state read stands once over Settings with its reason and Retry, UniFi's and Xray's facts a quiet dash, and its Retry pressed from the keys hands them on, never to the body", async () => {
    let failing = true
    const { page, close } = await open("settings")
    try {
      await page.route("**/api/state", (r) => (failing && r.request().method() === "GET" ? r.fulfill({ status: 500, contentType: "text/html", body: "<h1>500</h1>" }) : r.continue()))
      await page.reload()
      const failed = page.locator("[data-slot=main] [data-read-failed]")
      await retryAtRest(failed)
      assert.equal(await failed.count(), 1, "one failed read for the state")
      assert.match(await failed.innerText(), /HTTP 500/)
      assert.equal(await page.locator("[data-slot=main]").getByText("Unavailable", { exact: true }).count(), 2, "UniFi's and Xray's dash")
      assert.equal(await page.getByRole("button", { name: /^(UniFi|Xray): / }).count(), 0, "no failed mark's button")
      failing = false
      await failed.getByRole("button", { name: "Retry" }).focus()
      await page.keyboard.press("Enter")
      await until(async () => (await failed.count()) === 0, "the state read")
      await until(() => focusOffBody(page), "the keys handed on, not dropped to the body")
    } finally {
      await close()
    }
  })

  test("17. a failed settings read keeps Analytics' heading around its Retry, Check for updates a box that takes no press, and Retry from the keys hands them on", async () => {
    daemon.set({ readFails: { "api/settings": Infinity } })
    const { page, close } = await open("settings", { noCheck: true })
    try {
      const analytics = page.locator("main [data-slot=card]").filter({ has: page.getByText("Analytics", { exact: true }) })
      const retry = await retryAtRest(analytics)
      daemon.set({ readFails: {} })
      assert.equal(await analytics.getByText("Retention", { exact: true }).count(), 1, "its label kept too")
      const check = page.getByRole("switch", { name: "Automatic checks" })
      assert.deepEqual([await check.isDisabled(), await check.getAttribute("aria-checked")], [true, "false"], "Automatic checks drawn, taking no press")
      assert.equal(await page.getByRole("button", { name: /^Check for updates: / }).count(), 0, "no failed mark's button")
      await retry.focus()
      await page.keyboard.press("Enter")
      await settingsRead(page)
      await until(() => focusOffBody(page), "the keys handed on as the settings land")
      assert.equal(await isFocused(retention(page, "30d")), true, "to the stored choice")
      assert.equal(await check.isDisabled(), false, "Check for updates takes a press once the settings land")
    } finally {
      await close()
    }
  })

  test("17. a Retry left for the page's background while its read is out takes no keys back as the read lands", async () => {
    daemon.set({ readFails: { "api/settings": Infinity } })
    const { page, close } = await open("settings", { noCheck: true })
    try {
      const analytics = page.locator("main [data-slot=card]").filter({ has: page.getByText("Analytics", { exact: true }) })
      const retry = await retryAtRest(analytics)
      daemon.set({ readFails: {} })
      let release
      const out = new Promise((r) => { release = r })
      await page.route("**/api/settings", async (r) => { if (r.request().method() === "GET") await out; await r.continue() })
      await retry.focus()
      await page.keyboard.press("Enter")
      await until(async () => (await retry.getAttribute("aria-disabled")) === "true", "the Retry out")
      await page.locator("[data-slot=main] h1").click()
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "BODY", "the keys left for the background")
      release()
      await settingsRead(page)
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "BODY", "the landing takes no keys back")
    } finally {
      await close()
    }
  })
})

describe("Resources", () => {
  const card = (page) => page.locator("#resources")
  const metric = (page, word) => card(page).getByRole("button", { name: new RegExp("^" + word + " ") })
  const popup = (page) => page.locator('[role="tooltip"]')
  const set = (daemon_, core, host = { cpus: 4, memTotalBytes: null }) =>
    daemon.set({ resources: { daemon: daemon_, core, host, storage: { stateDbBytes: 0, metricsDbBytes: 0, dataDirBytes: 0, diskFreeBytes: null } } })
  const STOPPED = { running: false, cpuPercent: null, rssBytes: null, uptimeSeconds: null }

  test("each total opens its own breakdown on hover and on focus, with the largest contributors first", async () => {
    const { page, close } = await open("settings")
    try {
      const cpu = metric(page, "CPU")
      await cpu.waitFor()
      assert.equal(await shownWords(card(page)), "Resources CPU 1.7% RAM 62.9 MB (2.0%) Storage 78.1 MB")
      assert.equal(await toneOf(cpu.getByText("CPU", { exact: true })), "muted")
      assert.equal(await card(page).getByRole("button").count(), 3)
      const areas = await card(page).getByRole("button").evaluateAll((buttons) => buttons.map((b) => b.getBoundingClientRect()))
      for (const area of areas) {
        assert.ok(Math.abs(area.width - areas[0].width) < 1 && area.height === areas[0].height)
      }
      assert.ok(areas[0].width > 150, "the hover area reaches well past the CPU value")
      await cpu.hover({ position: { x: areas[0].width - 8, y: 15 } })
      await popup(page).waitFor()
      assert.equal(await shownWords(popup(page)), "sidegated up 5h 1.4% xray up 5h 0.3%")
      await page.mouse.move(1, 1)
      await popup(page).waitFor({ state: "detached" })
      await cpu.focus()
      await popup(page).waitFor()
      await page.keyboard.press("Tab")
      await popup(page).getByText("35.8 MB", { exact: true }).waitFor()
      assert.equal(await shownWords(popup(page)), "sidegated 35.8 MB (1.2%) xray 27.1 MB (0.9%)")
      await page.keyboard.press("Tab")
      await popup(page).getByText("state.db", { exact: true }).waitFor()
      assert.equal(await shownWords(popup(page)), "Other files 70.8 MB state.db 5.5 MB metrics.db 1.8 MB Free on /data 11.6 GB")
      await page.keyboard.press("Escape")
      await popup(page).waitFor({ state: "detached" })
      assert.ok(await metric(page, "Storage").evaluate((el) => el === document.activeElement))
      assert.equal(await page.getByText("Xray", { exact: true }).count(), 1, "About's Xray stays the one")
    } finally {
      await close()
    }
  })

  test("a stopped core stays visible and a first read's unknown CPU is never zero", async () => {
    set({ running: true, cpuPercent: null, rssBytes: 37_548_032, uptimeSeconds: 59 }, STOPPED)
    const { page, close } = await open("settings")
    try {
      await metric(page, "CPU").waitFor()
      assert.equal(await shownWords(card(page)), "Resources xray stopped CPU — RAM 35.8 MB Storage 0 MB")
      await card(page).getByRole("button", { name: /CPU measured at the next read.*xray Stopped/ }).focus()
      await popup(page).waitFor()
      assert.equal(await shownWords(popup(page)), "sidegated up 1m — xray Stopped")
      assert.equal(await toneOf(popup(page).getByText("Stopped", { exact: true })), "muted")
      await metric(page, "Storage").focus()
      await popup(page).getByText("state.db", { exact: true }).waitFor()
      assert.equal(await shownWords(popup(page)), "state.db 0 MB metrics.db 0 MB Other files 0 MB Free on /data —")
    } finally {
      await close()
    }
  })

  test("a missing RAM sample leaves its total unknown and CPU ranks the busier process first", async () => {
    set({ running: true, cpuPercent: 0.3, rssBytes: 37_548_032, uptimeSeconds: 18_240 }, { running: true, cpuPercent: 1.4, rssBytes: null, uptimeSeconds: null }, { cpus: 4, memTotalBytes: 3_221_225_472 })
    const { page, close } = await open("settings")
    try {
      await metric(page, "RAM").waitFor()
      assert.equal(await shownWords(card(page)), "Resources CPU 1.7% RAM — Storage 0 MB")
      await metric(page, "RAM").focus()
      await popup(page).waitFor()
      assert.equal(await shownWords(popup(page)), "sidegated 35.8 MB (1.2%) xray —")
      await metric(page, "CPU").focus()
      await popup(page).getByText("1.4%", { exact: true }).waitFor()
      assert.equal(await shownWords(popup(page)), "xray 1.4% sidegated up 5h 0.3%")
    } finally {
      await close()
    }
  })

  test("Russian totals stand a row each on a phone, and a tap shows the whole breakdown even with large text", async () => {
    for (const [width, scale] of [[390, 100], [320, 100], [320, 150]]) {
      const { page, close } = await open("settings", { width, locale: "ru-RU", touch: true })
      try {
        await page.evaluate((size) => { document.documentElement.style.fontSize = size + "%" }, scale)
        const metrics = card(page).getByRole("button")
        await metrics.first().waitFor()
        const rects = await metrics.evaluateAll((els) => els.map((el) => el.getBoundingClientRect()))
        assert.equal(rects.length, 3)
        assert.deepEqual([new Set(rects.map((r) => r.top)).size, new Set(rects.map((r) => r.left)).size], [3, 1], "a row each")
        for (const r of rects) assert.ok(r.height >= 44 && r.width >= 44 && r.left >= 0 && r.right <= width)
        assert.equal(await shownWords(card(page)), "Ресурсы ЦП 1,7% ОЗУ 62,9 МБ (2,0%) Данные 78,1 МБ")
        for (const [idx, text] of ["1,4%", "35,8 МБ", "70,8 МБ"].entries()) {
          await metrics.nth(idx).tap()
          const tip = popup(page)
          const value = tip.getByText(text, { exact: true })
          await value.waitFor()
          const bounds = await tip.boundingBox()
          assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width)
          assert.ok(await value.evaluate((e) => {
            const range = document.createRange()
            range.selectNodeContents(e)
            return range.getClientRects().length === 1
          }), `${width} at ${scale}%: ${text} fits on one line`)
          await metrics.nth(idx).tap()
          await tip.waitFor({ state: "detached" })
        }
        assert.ok(await card(page).evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
      } finally {
        await close()
      }
    }
  })

  test("a failed read stands in the card with its Retry", async () => {
    daemon.set({ readFails: { "api/resources": 1 } })
    const { page, close } = await open("settings")
    try {
      const retry = card(page).getByRole("button", { name: "Retry" })
      await retry.waitFor()
      await retry.click()
      await metric(page, "CPU").waitFor()
    } finally {
      await close()
    }
  })

  test("Resources are read every 5 s while Settings is shown, keeping the current breakdown open, never while the tab is hidden, and not once Settings is left", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      const reads = () => requests("GET", "api/resources").length
      await metric(page, "CPU").focus()
      await popup(page).getByText("1.4%", { exact: true }).waitFor()
      const first = reads()
      set({ running: true, cpuPercent: 2.6, rssBytes: 37_548_032, uptimeSeconds: 18_240 }, { running: true, cpuPercent: 0.3, rssBytes: 28_413_952, uptimeSeconds: 18_240 })
      await page.clock.fastForward(5_000)
      await until(() => reads() === first + 1, "the read 5 s on")
      await card(page).getByText("2.9%", { exact: true }).waitFor()
      await popup(page).getByText("2.6%", { exact: true }).waitFor()
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" })
        Object.defineProperty(document, "hidden", { configurable: true, get: () => true })
        document.dispatchEvent(new Event("visibilitychange"))
      })
      const hidden = reads()
      await page.clock.fastForward(20_000)
      await new Promise((r) => setTimeout(r, 300))
      assert.equal(reads(), hidden, "a hidden tab reads nothing")
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" })
        Object.defineProperty(document, "hidden", { configurable: true, get: () => false })
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await until(() => reads() > hidden, "a read once the tab is shown again")
      await nav(page).getByRole("link", { name: "Dashboard" }).click()
      await card(page).waitFor({ state: "detached" })
      await new Promise((r) => setTimeout(r, 300))
      const left = reads()
      await page.clock.fastForward(20_000)
      await new Promise((r) => setTimeout(r, 300))
      assert.equal(reads(), left, "a page that isn't Settings reads nothing")
    } finally {
      await close()
    }
  })
})

describe("Card headings", () => {
  const ICONS = { unifi: "router", analytics: "chart-column", updates: "circle-arrow-up", resources: "activity", about: "info" }
  const icon = (page, id) => page.locator(`#${id} [data-slot=card-header] svg.lucide-${ICONS[id]}`).first()
  const tint = async (page, id) => (await icon(page, id).getAttribute("class")).match(/text-\S+/)[0]
  const tints = async (page) => Object.fromEntries(await Promise.all(Object.keys(ICONS).map(async (id) => [id, await tint(page, id)])))
  const QUIET = { unifi: "text-success", analytics: "text-muted-foreground", updates: "text-muted-foreground", resources: "text-muted-foreground", about: "text-muted-foreground" }

  test("Updates' icon is brand while a release is offered and Resources' amber while xray is stopped", async () => {
    const { page, close } = await open("settings")
    try {
      await until(async () => (await tint(page, "unifi")) === "text-success", "UniFi answered")
      assert.deepEqual(await tints(page), QUIET)
    } finally { await close() }
    const running = { running: true, cpuPercent: 1, rssBytes: 1, uptimeSeconds: 1 }
    daemon.set({
      latest: "v0.2.0", update: { startedAt: new Date().toISOString(), check: { at: new Date().toISOString(), failure: null }, found: { version: "v0.2.0", restartsCore: false }, running: null, pressedAt: null, last: null },
      resources: { daemon: running, core: { running: false, cpuPercent: null, rssBytes: null, uptimeSeconds: null }, host: { cpus: 4, memTotalBytes: null }, storage: { stateDbBytes: 0, metricsDbBytes: 0, dataDirBytes: 0, diskFreeBytes: null } },
    })
    const offered = await open("settings")
    try {
      await offered.page.getByText("xray stopped", { exact: true }).waitFor()
      await offered.page.locator("#updates").getByRole("button", { name: "Update", exact: true }).waitFor()
      assert.deepEqual(await tints(offered.page), { ...QUIET, updates: "text-brand", resources: "text-warning" })
    } finally { await offered.close() }
  })

  test("every icon is 16px, in one column and centred on a one-line title at every width", async () => {
    for (const locale of ["en-US", "ru-RU"]) {
      const { page, close } = await open("settings", { locale })
      try {
        await page.locator("#resources button").nth(2).waitFor()
        await page.locator("#updates [data-slot=card-action] button").waitFor()
        for (const width of [1280, 768, 390, 320]) {
          await page.setViewportSize({ width, height: 900 })
          const rows = await Promise.all(Object.keys(ICONS).map((id) => icon(page, id).evaluate((svg) => {
            const [mark, title, card] = [svg, svg.nextElementSibling, svg.closest("[data-slot=card]")].map((el) => el.getBoundingClientRect())
            return { size: [mark.width, mark.height], left: mark.left - card.left, gap: title.left - mark.right, off: Math.abs(mark.top + mark.height / 2 - title.top - title.height / 2), lines: Math.round(title.height / parseFloat(getComputedStyle(svg.nextElementSibling).lineHeight)) }
          })))
          for (const [i, { off, ...row }] of rows.entries()) {
            assert.deepEqual(row, { size: [16, 16], left: 16, gap: 8, lines: 1 }, `${Object.keys(ICONS)[i]}, ${locale} at ${width}px`)
            assert.ok(off <= 0.5, `${Object.keys(ICONS)[i]} ${off}px off its title, ${locale} at ${width}px`)
          }
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, `${locale} at ${width}px`)
        }
      } finally { await close() }
    }
  })
})

test("Settings has no remote access card and reads no api/remote", async () => {
  const { page, close } = await open("settings")
  try {
    await page.locator("#analytics [data-slot=card]").waitFor()
    assert.equal(await page.getByText("Remote access", { exact: true }).count(), 0)
    assert.equal(await page.locator("#remote").count(), 0)
    assert.equal(requests("GET", "api/remote").length, 0)
  } finally {
    await close()
  }
})

describe("Updates", () => {
  const FOUND = { version: "v0.2.0", restartsCore: false }
  const ago = (hours) => new Date(Date.now() - hours * 3600e3).toISOString()
  /** The updater as a check made lately left it: nothing is fetched as the page loads. */
  const updater = (update = {}) => daemon.set({ latest: "v0.2.0", update: { startedAt: ago(0.1), check: { at: ago(0.1), failure: null }, found: null, running: null, pressedAt: null, last: null, ...update } })
  const last = (outcome, reason = null, version = "v0.2.0") => ({ attempt: "0123456789abcdef", version, at: ago(0.05), outcome, reason, message: "for the log" })
  const line = (page) => page.locator("[data-slot=update-line]")
  const button = (page, name) => line(page).getByRole("button", { name, exact: true })
  const updateButton = (page) => button(page, "Update")
  const checkButton = (page) => button(page, "Check")
  const confirm = (page) => page.getByRole("alertdialog", { name: "Update to v0.2.0?" })
  const mark = (page) => page.getByRole("img", { name: "Update to v0.2.0" })
  const card = (page) => page.locator("[data-radix-popper-content-wrapper]")
  const presses = () => requests("POST", "api/update")
  const checks = () => requests("POST", "api/update/check")
  const retention = (page, word) => page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio", { name: word, exact: true })
  const picked = async (page) => (await page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio", { checked: true }).innerText()).trim()
  const unplugged = unreachable
  const loads = (page) => page.evaluate(() => performance.getEntriesByType("navigation")[0].type)
  async function press(page) {
    await updateButton(page).click()
    await confirm(page).getByRole("button", { name: "Update", exact: true }).click()
    await confirm(page).waitFor({ state: "detached" })
  }
  /** The daemon stops until the page has noticed, and comes back as `build`, whatever the page then does. */
  async function restart(page, build = {}) {
    daemon.stop()
    await unplugged(page).waitFor()
    daemon.set(build)
    daemon.start()
  }
  const NEW = { version: "v0.2.0", release: "ba9876543210" }

  test("17. each load of the page makes one automatic check, on Dashboard too, with both tokens and no key, and the daemon keeps it to one a day and to the box", async () => {
    daemon.set({ latest: "v0.2.0", unifi: "unifi-1" })
    const { page, close } = await open("")
    try {
      await mark(page).first().waitFor()
      assert.deepEqual(checks().map(({ body, csrf, unifiCsrf, idempotencyKey, status }) => ({ body, csrf, unifiCsrf, idempotencyKey, status })), [{ body: '{"auto":true}', csrf: "token-1", unifiCsrf: "unifi-1", idempotencyKey: null, status: 200 }])
      daemon.set({ latest: "v0.3.0" })
      await page.reload()
      await mark(page).first().waitFor()
      await until(() => checks().length === 2, "the next load's own check")
      await page.waitForTimeout(300)
      assert.equal(await mark(page).count(), 1, "within the day nothing is fetched")
      assert.equal(checks().length, 2)
      assert.equal(presses().length, 0)
    } finally {
      await close()
    }
  })

  test("17. an available release links straight to Updates beside Settings, including in the phone menu", async () => {
    updater({ found: FOUND })
    const aurora = daemon.source("aurora")
    daemon.set({ sources: new Map([["aurora", { ...aurora, origin: { ...aurora.origin, provider: { ...aurora.origin.provider, quota: { ...aurora.origin.provider.quota, expires: ago(-71) } } } }]]) })
    for (const width of [1280, 390]) {
      const { page, close } = await open("settings", { width, touch: width < 768 })
      try {
        await updateButton(page).waitFor()
        assert.equal(await shownWords(line(page)), "Updates Update v0.1.0 v0.2.0 Release notes")
        assert.equal((await line(page).textContent()).replace(/\s+/g, " "), "UpdatesUpdateRunning v0.1.0, newer v0.2.0Release notes")
        assert.equal(await toneOf(line(page).getByText("v0.2.0")), "plain")
        assert.equal(await line(page).getByRole("link", { name: "Release notes for v0.2.0 (opens in new tab)" }).getAttribute("href"), "https://example.test/OWNER/sidegate/releases/tag/v0.2.0")
        assert.equal(await checkButton(page).count(), 0, "no check while one is offered")
        const size = await updateButton(page).boundingBox()
        if (width < 768) {
          const menu = page.getByRole("button", { name: "Menu, update to v0.2.0" })
          const [disc, dot] = await menu.evaluate((b) => ["svg[role=img]", "span.size-1\\.5"].map((q) => b.querySelector(q).getBoundingClientRect().toJSON()))
          assert.ok(dot.bottom <= disc.top || dot.left >= disc.right, `the dot and the mark don't meet: ${JSON.stringify([dot, disc])}`)
          await menu.tap()
          await page.getByRole("dialog").getByRole("link", { name: "Settings", exact: true }).waitFor()
        } else {
          assert.equal(size.height, 28, `Update is Save's 28 px: ${size.height}`)
          assert.equal(await updateButton(page).getAttribute("data-variant"), "default", "the page's one call to act, in the primary")
          const entry = nav(page).getByRole("link", { name: "Settings" })
          assert.equal(await entry.getByRole("img", { name: "Update to v0.2.0" }).count(), 0)
          assert.equal((await entry.innerText()).trim(), "Settings")
          await nav(page).getByRole("link", { name: "Dashboard" }).click()
          await tile(page, "EU").waitFor()
          assert.equal(await mark(page).count(), 1, "on every tab")
        }
        const shortcut = page.getByRole("link", { name: /Update available/ })
        await shortcut.getByRole("img", { name: "Update to v0.2.0" }).waitFor()
        const settingsLink = page.getByRole("link", { name: "Settings", exact: true })
        const [sb, ub] = [await settingsLink.boundingBox(), await shortcut.boundingBox()]
        assert.ok(sb && ub && Math.abs(ub.height - sb.height) <= 1, `update shortcut matches Settings height: ${ub?.height} vs ${sb?.height}`)
        assert.ok(ub && ub.width > ub.height, `update shortcut is wider than its height: ${ub?.width}x${ub?.height}`)
        if (width < 768) assert.ok(ub && ub.width >= 44 && ub.height >= 44, `update shortcut meets 44px touch target: ${ub?.width}x${ub?.height}`)
        if (width >= 768) {
          const shown = await hoverCard(page, shortcut)
          assert.ok(Math.abs(shown.box.x - ub.x - ub.width - 4) <= 1, `its card opens to the right of the sidebar: ${JSON.stringify(shown)}`)
        }
        await shortcut.click()
        await page.waitForURL(/settings#updates$/)
        if (width >= 768) {
          await until(async () => (await settingsLink.getAttribute("aria-current")) === "page", "Settings stays highlighted when opened via the update shortcut")
          assert.equal(await shortcut.getAttribute("aria-current"), null, "the update shortcut never highlights as its own active page")
        }
        await until(() => updateButton(page).evaluate((b) => b.getBoundingClientRect().bottom <= innerHeight && b.getBoundingClientRect().top > 0), "update button in view")
        assert.equal(await confirm(page).count(), 0, "the shortcut never starts an update")
      } finally {
        await close()
      }
    }
  })

  test("17. Update asks once, Cancel focused; Cancel and Escape send nothing and give the focus back, and only an update that restarts Xray has the line", async () => {
    for (const restartsCore of [false, true]) {
      daemon.reset()
      updater({ found: { ...FOUND, restartsCore } })
      const { page, close } = await open("settings")
      try {
        for (const leave of ["Cancel", "Escape"]) {
          await updateButton(page).click()
          await confirm(page).waitFor()
          assert.equal(
            (await confirm(page).innerText()).replace(/\s+/g, " ").trim(),
            restartsCore
              ? "Update to v0.2.0? Updates from v0.1.0 to v0.2.0. All clients will disconnect briefly. Cancel Update"
              : "Update to v0.2.0? Updates from v0.1.0 to v0.2.0. Cancel Update",
          )
          assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel")
          await page.keyboard.press(leave === "Cancel" ? "Enter" : "Escape")
          await confirm(page).waitFor({ state: "detached" })
          await until(() => updateButton(page).evaluate((b) => document.activeElement === b), "the focus back on Update")
        }
        assert.equal(presses().length, 0)
        await press(page)
        await until(() => presses().length === 1, "the press")
        const [{ body, csrf, idempotencyKey, status }] = presses()
        assert.deepEqual([JSON.parse(body), csrf, idempotencyKey, status], [{ version: "v0.2.0", restartsCore }, "token-1", null, 202])
      } finally {
        await close()
      }
    }
  })

  test("17. while an update runs Update stays, disabled, its spinner in its icon's place, on whichever tab it is come back to, and the view is read every 2 s; at rest it isn't", async () => {
    updater({ found: FOUND })
    const { page, close } = await open("settings", { clock: true, noCheck: true })
    const reads = () => requests("GET", "api/update").length
    try {
      await updateButton(page).waitFor()
      const rest = reads()
      await page.clock.fastForward(10_000)
      await page.waitForTimeout(300)
      assert.equal(reads(), rest, "nothing runs, so nothing is read again")
      await press(page)
      const running = async () => [await updateButton(page).isDisabled(), await updateButton(page).getAttribute("aria-busy"), await updateButton(page).locator("svg").count(), await shownWords(line(page))]
      await until(async () => (await running())[0], "Pending")
      await until(() => requests("GET", "api/update").length > rest, "the view read after the press")
      assert.deepEqual(await running(), [true, "true", 1, "Updates Update v0.1.0 v0.2.0 Release notes"])
      assert.equal(await checkButton(page).count(), 0)
      await nav(page).getByRole("link", { name: "Events" }).click()
      for (let i = 0; i < 3; i++) {
        const before = reads()
        await page.clock.fastForward(2_000)
        await until(() => reads() > before, "the next read, on another tab")
      }
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await updateButton(page).waitFor()
      assert.deepEqual(await running(), [true, "true", 1, "Updates Update v0.1.0 v0.2.0 Release notes"])
      assert.equal(presses().length, 1)
      daemon.endUpdate({ outcome: "rolledBack" })
      await page.clock.fastForward(2_000)
      await button(page, "Update: Rolled back").waitFor()
      const ended = reads()
      await page.clock.fastForward(10_000)
      await page.waitForTimeout(300)
      assert.ok(reads() <= ended + 1, "read no more once it ended")
    } finally {
      await close()
    }
  })

  test("17. the page goes away and comes back: the daemon's mark and the dimming while it is gone, then the tab reloads itself onto the new release, whose version is all that says so", async () => {
    updater({ found: FOUND })
    for (const path of ["settings", ""]) {
      daemon.reset()
      updater({ found: FOUND })
      const { page, close } = await open(path)
      try {
        await mark(page).waitFor()
        if (path === "settings") {
          await press(page)
          await until(() => updateButton(page).isDisabled(), "running")
        }
        assert.equal(await loads(page), "navigate")
        daemon.stop()
        await unplugged(page).waitFor()
        if (path === "settings") {
          assert.equal(await updateButton(page).isDisabled(), true, "still Pending while the daemon is away")
          assert.equal(await shownWords(line(page)), "Updates Update v0.1.0 v0.2.0 Release notes")
          daemon.endUpdate({ outcome: "landed" })
        }
        daemon.set(NEW)
        daemon.start()
        await until(async () => (await loads(page).catch(() => null)) === "reload", "the tab reloaded itself", 20_000)
        await unplugged(page).waitFor({ state: "detached" })
        await mark(page).waitFor({ state: "detached" })
        if (path === "") await nav(page).getByRole("link", { name: "Settings" }).click()
        await checkButton(page).waitFor()
        assert.equal(await shownWords(line(page)), "Updates Check")
        assert.equal(await toast(page, "").count(), 0)
        assert.ok(page.url().endsWith(path === "" ? "/settings" : path))
      } finally {
        await close()
      }
    }
  })

  test("17. a reconnect to the same release reloads nothing, and one to a release that went back before the page was told reloads nothing", async () => {
    updater({ found: FOUND })
    const { page, close } = await open("settings")
    try {
      await updateButton(page).waitFor()
      await restart(page)
      await unplugged(page).waitFor({ state: "detached" })
      await page.waitForTimeout(300)
      assert.equal(await loads(page), "navigate")

      await retention(page, "90d").click()
      await restart(page, NEW)
      await toast(page, "v0.2.0").waitFor({ timeout: 20_000 })
      await unplugged(page).waitFor({ state: "detached" })
      await restart(page, { version: "v0.1.0", release: "0123456789ab" })
      await toast(page, "v0.2.0").waitFor({ state: "detached", timeout: 20_000 })
      await unplugged(page).waitFor({ state: "detached" })
      assert.equal(await toast(page, "").count(), 0, "put back: the page is this release's")
      assert.equal(await loads(page), "navigate")
    } finally {
      await close()
    }
  })

  for (const [what, path, edit, kept] of [
    ["a pick not saved", "settings", (page) => retention(page, "90d").click(), async (page) => assert.equal(await picked(page), "90d")],
    ["a key typed", "settings", (page) => page.getByLabel("API key", { exact: true }).fill("k3y"), async (page) => assert.equal(await page.getByLabel("API key", { exact: true }).inputValue(), "k3y")],
    ["a name typed", "sources/aurora", async (page) => {
      await page.getByRole("button", { name: /^Rename / }).click()
      await page.getByLabel(/^Name of /).fill("Boreal")
    }, async (page) => assert.equal(await page.getByLabel(/^Name of /).inputValue(), "Boreal")],
    ["a write out", "settings", async (page) => {
      await page.route("**/api/settings/updates", () => {})
      await page.getByRole("switch", { name: "Automatic checks" }).click()
      await page.locator("button[data-control=update-preferences]").click()
    }, async (page) => assert.equal(await page.getByRole("switch", { name: "Automatic checks" }).isChecked(), false)],
  ]) {
    test(`17. a page with ${what} isn't reloaded: a toast names the release that came back and its Reload does it`, async () => {
      const { page, close } = await open(path)
      try {
        await edit(page)
        await restart(page, NEW)
        const said = toast(page, "v0.2.0")
        await said.waitFor({ timeout: 20_000 })
        assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "Updated to v0.2.0 · save your changes first Reload")
        assert.equal(await said.locator("[data-toast=ok]").count(), 1)
        assert.equal(await said.getByRole("button", { name: "Dismiss" }).count(), 1, "it stays until pressed or dismissed")
        await unplugged(page).waitFor({ state: "detached" })
        assert.equal(await loads(page), "navigate")
        await kept(page)
        if (path === "settings") {
          const about = page.locator("main [data-slot=card]").filter({ has: page.getByText("About", { exact: true }) })
          await about.getByText("v0.2.0", { exact: true }).waitFor()
          assert.equal(await checkButton(page).count(), 1, "About is the new daemon's")
        }
        /* What isn't saved makes the browser ask before the reload drops it. */
        const asked = new Promise((resolve) => page.once("dialog", (dialog) => { resolve(dialog.type()); void dialog.accept() }))
        await said.getByRole("button", { name: "Reload" }).click()
        assert.equal(await asked, "beforeunload")
        await until(async () => (await loads(page).catch(() => null)) === "reload", "reloaded")
      } finally {
        await close()
      }
    })
  }

  test("17. an edit put back as it was doesn't hold the reload", async () => {
    const { page, close } = await open("settings")
    try {
      await retention(page, "90d").click()
      await retention(page, "30d").click()
      await page.getByLabel("API key", { exact: true }).fill("k3y")
      await page.getByLabel("API key", { exact: true }).fill("")
      await restart(page, NEW)
      await until(async () => (await loads(page).catch(() => null)) === "reload", "reloaded", 20_000)
    } finally {
      await close()
    }
  })

  /** An end of each kind: an outcome's own words, the longest reason's, and the roll-back whose Retry runs on. update.test.ts
   * holds every reason to its words. */
  const FAILED = [["refused", null, "Refused"], ["failed", "noRoom", "Not enough space on /data"], ["rolledBack", null, "Rolled back"]]
  test("17. an update that failed is the muted cross in Update's place, whose card is the reason and Retry, which asks as it stands now", async () => {
    for (const [outcome, reason, words] of FAILED) {
      daemon.reset()
      updater({ found: FOUND, last: last(outcome, reason) })
      const { page, close } = await open("settings")
      try {
        const cross = button(page, `Update: ${words}`)
        await cross.waitFor()
        assert.equal(await updateButton(page).count(), 0)
        assert.equal(await toneOf(cross), "muted")
        assert.equal(await shownWords(line(page)), "Updates v0.1.0 v0.2.0 Release notes")
        await cross.click()
        assert.equal(await shownWords(card(page)), `${words} Retry`)
        if (words !== "Rolled back") continue
        updater({ found: { ...FOUND, restartsCore: true }, last: last(outcome, reason) })
        await page.reload()
        await cross.click()
        await card(page).getByRole("button", { name: "Retry" }).click()
        await confirm(page).getByText("All clients will disconnect briefly.").waitFor()
        await card(page).waitFor({ state: "detached", timeout: 2000 })
        await page.keyboard.press("Escape")
        await until(() => cross.evaluate((b) => document.activeElement === b), "the focus back on the cross")
        await cross.click()
        await card(page).getByRole("button", { name: "Retry" }).click()
        await confirm(page).getByRole("button", { name: "Update", exact: true }).click()
        await until(() => updateButton(page).isDisabled().catch(() => false), "running again, in Update")
        assert.equal(await cross.count(), 0)
        assert.deepEqual(presses().map((r) => JSON.parse(r.body)), [{ version: "v0.2.0", restartsCore: true }])
      } finally {
        await close()
      }
    }
  })

  test("17. one cut in its switch is the amber cross before Update, read on until it says how it ended; recovery needed links its guide; a landing whose cleanup failed says so beside Check", async () => {
    updater({ found: FOUND, last: last("failed", "interrupted") })
    const { page, close } = await open("settings")
    try {
      const cut = button(page, "Update: Interrupted")
      await cut.waitFor()
      assert.equal(await updateButton(page).isEnabled(), true)
      const ink = (token) => page.evaluate((className) => { const x = document.body.appendChild(Object.assign(document.createElement("i"), { className })); const c = getComputedStyle(x).color; x.remove(); return c }, token)
      assert.equal(await cut.evaluate((b) => getComputedStyle(b).color), await ink("text-warning"))
      updater({ found: FOUND, last: last("putBackFailed") })
      const needed = button(page, "Update: Recovery needed")
      await needed.waitFor()
      assert.equal(await updateButton(page).isEnabled(), false, "no other try while recovery over SSH is needed")
      assert.equal(await shownWords(line(page)), "Updates Update v0.1.0 v0.2.0 Release notes", "Update stays with the offer, disabled")
      assert.equal(await needed.evaluate((b) => getComputedStyle(b).color), await ink("text-destructive"))
      await needed.click()
      assert.equal(await shownWords(card(page)), "Recovery needed Recovery guide", "the guide's link says what it opens")
      assert.equal(await card(page).getByRole("link", { name: "Open recovery guide" }).getAttribute("href"), "https://example.test/OWNER/sidegate/blob/v0.1.0/docs/operate.md")
      await page.keyboard.press("Escape")
      daemon.set(NEW)
      updater({ last: last("landedWithError") })
      await page.reload()
      const untidy = button(page, "Update: Cleanup failed")
      await untidy.click()
      assert.equal(await shownWords(card(page)), "Cleanup failed")
      assert.equal(await shownWords(line(page)), "Updates Check")
      assert.equal(await checkButton(page).count(), 1)
      assert.equal(await mark(page).count(), 0)
    } finally {
      await close()
    }
  })

  test("17. an update that found another release the latest takes its offer away, says so beside Check, and the next load's check offers the other", async () => {
    updater({ found: FOUND })
    const { page, close } = await open("settings")
    try {
      await press(page)
      await until(() => updateButton(page).isDisabled(), "running")
      daemon.set({ latest: "v0.3.0" })
      daemon.endUpdate({ outcome: "failed", reason: "offerChanged" })
      await button(page, "Update: Release changed").waitFor()
      assert.equal(await shownWords(line(page)), "Updates Check")
      assert.equal(await mark(page).count(), 0)
      await page.reload()
      await updateButton(page).waitFor()
      assert.equal(await shownWords(line(page)), "Updates Update v0.1.0 v0.3.0 Release notes")
    } finally {
      await close()
    }
  })

  test("17. a press the daemon refuses is its toast, and About shows what is offered now", async () => {
    updater({ found: FOUND })
    const { page, close } = await open("settings")
    const said = async (text) => {
      await toast(page, text).waitFor()
      return (await toast(page, text).innerText()).replace(/\s+/g, " ").trim()
    }
    try {
      await updateButton(page).click()
      await confirm(page).waitFor()
      updater({ found: { version: "v0.3.0", restartsCore: true } })
      await confirm(page).getByRole("button", { name: "Update", exact: true }).click()
      assert.equal(await said("release changed"), "Update release changed")
      await line(page).getByText("v0.3.0").waitFor()
      assert.deepEqual(presses().map((r) => [r.status, JSON.parse(r.body)]), [[422, { version: "v0.2.0", restartsCore: false }]], "what its confirm said")

      for (const [status, body, words] of [
        [409, { kind: "capacity", reason: "lifecycleRunning", message: "x" }, "Update busy"],
        [401, null, "Update session expired Sign in"],
        [429, null, "Update HTTP 429"],
      ]) {
        await page.route("**/api/update", (r) => (r.request().method() === "POST" ? r.fulfill({ status, contentType: body ? "application/json" : "text/html", body: body ? JSON.stringify(body) : "<h1>no</h1>" }) : r.continue()))
        await updateButton(page).click()
        await page.getByRole("alertdialog").getByRole("button", { name: "Update", exact: true }).click()
        assert.equal(await said(words.replace("Update ", "").replace(" Sign in", "")), words)
        await until(() => updateButton(page).isEnabled(), "Update again")
        await page.unroute("**/api/update")
      }
      assert.equal(presses().length, 1, "each of those stopped in front, and none was sent again")
    } finally {
      await close()
    }
  })

  test("17. a press sends once: one whose answer is lost is read from the view, and said only when nothing there is of it", async () => {
    updater({ found: FOUND })
    const { page, close } = await open("settings")
    try {
      let sent = 0
      let lands = true
      await page.route("**/api/update", async (r) => {
        if (r.request().method() !== "POST") return r.continue()
        sent++
        if (lands) await r.fetch()
        return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ kind: "unavailable", reason: "unavailable", message: "x" }) })
      })
      await press(page)
      await until(() => updateButton(page).isDisabled(), "running, as the view says")
      await page.waitForTimeout(500)
      assert.equal(await toast(page, "").count(), 0)
      daemon.endUpdate({ outcome: "failed", reason: "checksum" })
      await button(page, "Update: Checksum mismatch").click()
      lands = false
      await card(page).getByRole("button", { name: "Retry" }).click()
      await confirm(page).getByRole("button", { name: "Update", exact: true }).click()
      await toast(page, "HTTP 503").waitFor()
      assert.equal((await toast(page, "HTTP 503").innerText()).replace(/\s+/g, " ").trim(), "Update HTTP 503")
      await button(page, "Update: Checksum mismatch").waitFor()
      assert.equal(sent, 2)
    } finally {
      await close()
    }
  })

  test("17. a press refused for its token reads the session again and goes once more, and the daemon takes one", async () => {
    updater({ found: FOUND })
    const { page, close } = await open("settings")
    try {
      await updateButton(page).waitFor()
      daemon.rotateToken()
      await press(page)
      await until(() => presses().length === 2, "sent again")
      await until(() => updateButton(page).isDisabled(), "running")
      assert.deepEqual(presses().map((r) => [r.csrf, r.status]), [["token-1", 403], ["token-2", 202]])
    } finally {
      await close()
    }
  })

  test("17. Check now pressed is the same 24px icon button with the spinner its one mark, the sign unmounted, at half strength and keeping the keys", async () => {
    daemon.set({ settings: { ...daemon.settings(), checkForUpdates: false } })
    const { page, close } = await open("settings")
    try {
      await checkButton(page).waitFor()
      const shape = () => checkButton(page).evaluate((el) => {
        const { width, height } = el.getBoundingClientRect()
        /* Its own box, not its turning one's bounds. */
        const marks = [...el.querySelectorAll("svg")].map((s) => ({ slot: s.dataset.slot ?? "icon", size: getComputedStyle(s).width }))
        return { width, height, marks, held: el.getAttribute("aria-disabled"), opacity: getComputedStyle(el).opacity, focused: el === document.activeElement }
      })
      const idle = await shape()
      let answer
      const held = new Promise((done) => { answer = done })
      await page.route("**/api/update/check", async (r) => { await held; await r.continue() })
      await checkButton(page).focus()
      await page.keyboard.press("Enter")
      await until(async () => (await shape()).opacity === "0.5", "Pending, faded")
      assert.deepEqual(await shape(), { ...idle, marks: [{ slot: "spinner", size: idle.marks[0].size }], held: "true", opacity: "0.5", focused: true })
      answer()
      await until(() => checkButton(page).isEnabled(), "answered")
      assert.equal(await checkButton(page).evaluate((el) => el === document.activeElement), true, "the keys still on it")
    } finally {
      await close()
    }
  })

  test("17. Check is Pending until what it found is shown; found nothing newer, it is as it was, a failure is the muted mark beside it, and it always fetches", async () => {
    daemon.set({ settings: { ...daemon.settings(), checkForUpdates: false } })
    const { page, close } = await open("settings")
    try {
      await checkButton(page).waitFor()
      await until(() => checks().length === 1, "the load's automatic check")
      assert.equal(await shownWords(line(page)), "Updates Check", "the load's check says nothing")
      let answer
      const held = new Promise((done) => { answer = done })
      await page.route("**/api/update/check", async (r) => { await held; await r.continue() })
      await checkButton(page).click()
      await until(async () => (await checkButton(page).getAttribute("aria-busy")) === "true", "Pending")
      assert.equal(await checkButton(page).isDisabled(), true)
      answer()
      await until(() => checkButton(page).isEnabled(), "answered")
      await page.unroute("**/api/update/check")
      await until(async () => (await shownWords(line(page))) === "Updates Up to date Check", "a press that found nothing newer says so")
      assert.equal(await line(page).getByRole("status").innerText(), "Up to date")
      assert.deepEqual(checks().map((r) => r.body), ['{"auto":true}', '{"auto":false}'])

      for (const [failure, words] of [["unreachable", "Could not reach GitHub"], ["clockWrong", "Clock is wrong"], ["filesUnavailable", "Release files unavailable"], ["malformed", "Unknown format"]]) {
        daemon.set({ checkFails: failure })
        await checkButton(page).click()
        const why = line(page).getByRole("button", { name: new RegExp(`^Check for updates: ${words}, `) })
        await why.waitFor()
        assert.equal(await toneOf(why), "muted")
        assert.equal(await shownWords(line(page)), "Updates Check")
      }
      await line(page).getByRole("button", { name: /^Check for updates: / }).click()
      assert.match(await shownWords(card(page)), /^Unknown format (now|\d+\w+ ago|just now)/)
      await page.keyboard.press("Escape")
      daemon.set({ checkFails: null })
      await checkButton(page).click()
      await until(async () => (await shownWords(line(page))) === "Updates Up to date Check", "the next press that found nothing newer")
      await until(async () => (await shownWords(line(page))) === "Updates Check", "Up to date goes after a moment")
      daemon.set({ latest: "v0.2.0" })
      await checkButton(page).click()
      await updateButton(page).waitFor()
      assert.equal(await shownWords(line(page)), "Updates Update v0.1.0 v0.2.0 Release notes")
      assert.equal(await line(page).getByRole("button").count(), 1, "the offer stands alone")

      daemon.reset()
      await page.reload()
      await checkButton(page).waitFor()
      await page.route("**/api/update/check", (r) => r.abort())
      await checkButton(page).click()
      await toast(page, "gateway not answering").waitFor()
      assert.equal((await toast(page, "gateway not answering").innerText()).replace(/\s+/g, " ").trim(), "Update check gateway not answering")
      assert.equal(await checkButton(page).isEnabled(), true)
    } finally {
      await close()
    }
  })

  test("17. Check now pressed from the keys that finds a release hands them to Update", async () => {
    daemon.set({ latest: "v0.1.0" })
    const { page, close } = await open("settings")
    try {
      await checkButton(page).waitFor()
      await until(() => checks().length === 1, "the load's automatic check")
      daemon.set({ latest: "v0.2.0" })
      await checkButton(page).focus()
      await page.keyboard.press("Enter")
      await updateButton(page).waitFor()
      await until(() => updateButton(page).evaluate((el) => el === document.activeElement), "the keys on Update, never the body")
      assert.equal(await line(page).getByText("Up to date").count(), 0)
    } finally {
      await close()
    }
  })

  test("17. a release the load's own check finds takes no keys onto Update", async () => {
    daemon.set({ latest: "v0.2.0" })
    const { page, close } = await open("settings")
    try {
      let release
      const out = new Promise((r) => { release = r })
      await page.route("**/api/update/check", async (r) => { await out; await r.continue() })
      daemon.reset()
      daemon.set({ latest: "v0.2.0" })
      await page.reload()
      await checkButton(page).waitFor()
      release()
      await updateButton(page).waitFor()
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "BODY", "the keys stay where they were")
    } finally {
      await close()
    }
  })

  test("17. a development build's About is its version and Xray's: no Check, no box, no Update, no mark", async () => {
    updater({ found: FOUND })
    daemon.set({ version: "dev-7990743", release: null })
    const { page, close } = await open("settings")
    try {
      const about = page.locator("main [data-slot=card]").filter({ has: page.getByText("About", { exact: true }) })
      await about.getByText("dev-7990743", { exact: true }).waitFor()
      assert.equal(await shownWords(about), "About sidegate dev-7990743 Xray v26.10.31")
      assert.equal(await line(page).count(), 0)
      assert.equal(await mark(page).count(), 0)
    } finally {
      await close()
    }
  })

  const CANDIDATE = "v0.3.0-rc.1"
  const candidates = (page) => page.getByRole("switch", { name: "Release candidates" })
  const preferences = (page) => page.getByRole("group", { name: "Update preferences" })
  const savePreferences = (page) => preferences(page).getByRole("button", { name: "Save" })

  test("Updates holds both edits for one Save, and Discard restores both without an offer, a check or a write", async () => {
    const { page, close } = await open("settings", { width: 390, touch: true })
    try {
      const automatic = page.getByRole("switch", { name: "Automatic checks" })
      await until(async () => (await automatic.isChecked()) && checks().length === 1, "initial check")
      const stored = daemon.settings()
      const begin = async () => { await candidates(page).tap(); await automatic.tap() }
      await begin()
      assert.equal(await automatic.isChecked(), false)
      assert.equal(await candidates(page).isChecked(), true)
      await preferences(page).getByRole("button", { name: "Discard" }).tap()
      await preferences(page).waitFor({ state: "detached" })
      assert.equal(await automatic.isChecked(), true)
      assert.equal(await candidates(page).isChecked(), false)
      assert.deepEqual(daemon.settings(), stored)
      assert.equal(requests("PUT", "api/settings/updates").length, 0)
      assert.equal(checks().length, 1)
      await begin()
      await savePreferences(page).tap()
      await preferences(page).waitFor({ state: "detached" })
      assert.deepEqual(daemon.settings(), { ...stored, checkForUpdates: false, releaseCandidates: true, revision: stored.revision + 1 })
      assert.equal(requests("PUT", "api/settings/updates").length, 1)
      assert.equal(checks().length, 1, "saving both never auto-checks the candidate channel while checks are off")
      await page.reload()
      await until(async () => await candidates(page).isChecked(), "both values read after a reload")
      assert.equal(await automatic.isChecked(), false)
    } finally {
      await close()
    }
  })

  test("an unanswered Updates Save retries both preferences under the same key and keeps edits made after it", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      const automatic = page.getByRole("switch", { name: "Automatic checks" })
      await until(async () => await automatic.isChecked(), "initial settings")
      const keys = []
      let sending = false
      await page.route("**/api/settings/updates", (r) => {
        keys.push(r.request().headers()["idempotency-key"])
        return sending ? r.continue() : r.abort()
      })
      await automatic.click()
      await candidates(page).click()
      await savePreferences(page).click()
      await page.clock.fastForward(31_000)
      const updates = page.locator("#updates")
      await updates.getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await toast(page, "timed out").count(), 0)
      await candidates(page).click()
      assert.equal(await candidates(page).isChecked(), false, "the new preference matches the value before Save")
      sending = true
      await updates.getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => daemon.settings().releaseCandidates && !daemon.settings().checkForUpdates, "Retry uses the original snapshot")
      await updates.getByText("Request timed out", { exact: true }).waitFor({ state: "hidden" })
      assert.ok(keys.length >= 2 && keys[0] && keys.every((key) => key === keys[0]))
      await savePreferences(page).waitFor()
      assert.equal(await candidates(page).isChecked(), false, "the later edit stays local")
      await savePreferences(page).click()
      await preferences(page).waitFor({ state: "hidden" })
      assert.equal(daemon.settings().releaseCandidates, false)
      assert.notEqual(keys.at(-1), keys[0])
    } finally {
      await close()
    }
  })

  test("the Updates draft can survive a leave and follow an untouched field edited in another tab", async () => {
    const { page, close } = await open("settings")
    try {
      const automatic = page.getByRole("switch", { name: "Automatic checks" })
      await until(async () => automatic.isChecked(), "initial settings")
      await candidates(page).click()
      await page.getByRole("link", { name: "Events" }).first().click()
      const ask = page.getByRole("alertdialog")
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await until(() => candidates(page).evaluate((e) => e === document.activeElement), "Keep editing returns to the last switch")
      assert.ok(await candidates(page).isChecked())
      assert.equal(daemon.settings().releaseCandidates, false)
      daemon.changeSettings({ checkForUpdates: false })
      await until(async () => !await automatic.isChecked(), "other writer's automatic checks")
      await savePreferences(page).click()
      await preferences(page).waitFor({ state: "detached" })
      assert.equal(daemon.settings().releaseCandidates, true)
      assert.equal(daemon.settings().checkForUpdates, false)
    } finally {
      await close()
    }
  })
  const shown = (page, words, what) => until(async () => (await shownWords(line(page))) === words, what)
  /** Whether `words` stood in Updates' line at any moment from now on. */
  async function everShown(page, words) {
    await page.evaluate((words) => {
      window.everShown = false
      const look = () => { if (document.querySelector("[data-slot=update-line]")?.textContent.includes(words)) window.everShown = true }
      new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true })
    }, words)
    return () => page.evaluate(() => window.everShown)
  }

  test("release candidates are off at first and say what they do; after Save the candidate is offered where checks are automatic, and given up the stable release is again, the candidate's offer never back", async () => {
    updater({ found: FOUND })
    daemon.set({ candidate: CANDIDATE })
    const { page, close } = await open("settings")
    try {
      await updateButton(page).waitFor()
      const box = candidates(page)
      assert.equal(await box.getAttribute("aria-checked"), "false", "the stable releases by default")
      const ABOUT = "Offers test builds before they become stable. Switching it off keeps the installed version."
      assert.equal(await page.getByText(ABOUT).isVisible(), false, "nothing said at rest")
      assert.equal(await box.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby"))?.textContent), ABOUT)
      const about = page.getByRole("button", { name: ABOUT })
      await about.click()
      await page.locator("[role=tooltip]").getByText(ABOUT, { exact: true }).waitFor()
      await page.keyboard.press("Escape")
      await page.locator("[role=tooltip]").waitFor({ state: "detached" })
      await page.keyboard.press("Enter")
      await page.locator("[role=tooltip]").getByText(ABOUT, { exact: true }).waitFor()
      await page.keyboard.press("Escape")
      await until(() => checks().length === 1, "the load's automatic check")
      await box.click()
      await savePreferences(page).click()
      await shown(page, `Updates Update v0.1.0 ${CANDIDATE} Release notes`, "the candidate offered")
      assert.deepEqual(requests("PUT", "api/settings/updates").map((r) => JSON.parse(r.body)), [{ checkForUpdates: true, releaseCandidates: true }])
      assert.deepEqual(checks().map((r) => r.body), ['{"auto":true}', '{"auto":true}'], "the move's own automatic check")
      assert.equal(await box.getAttribute("aria-checked"), "true")
      await box.click()
      await savePreferences(page).click()
      await shown(page, "Updates Update v0.1.0 v0.2.0 Release notes", "the stable release offered again")
      const seen = await everShown(page, CANDIDATE)
      await until(() => checks().length === 3, "the stable channel checked again, its last check the candidates'")
      await page.waitForTimeout(500)
      assert.equal(await seen(), false, "the candidate's offer never comes back")
      assert.equal(daemon.settings().releaseCandidates, false)
      assert.equal(await mark(page).count(), 1)
    } finally {
      await close()
    }
  })

  test("with checks not automatic, a move of the channel takes the other's offer away and leaves Check alone, which then fetches the channel's head", async () => {
    updater({ found: FOUND })
    daemon.set({ candidate: CANDIDATE, settings: { ...daemon.settings(), checkForUpdates: false } })
    const { page, close } = await open("settings")
    try {
      await updateButton(page).waitFor()
      await until(() => checks().length === 1, "the load's automatic check")
      await candidates(page).click()
      await savePreferences(page).click()
      await shown(page, "Updates Check", "the stable offer goes, and nothing stands beside Check")
      assert.equal(await mark(page).count(), 0)
      await page.waitForTimeout(300)
      assert.equal(checks().length, 1, "no check while checks aren't automatic")
      await checkButton(page).click()
      await shown(page, `Updates Update v0.1.0 ${CANDIDATE} Release notes`, "Check finds the candidate")
      assert.deepEqual(checks().map((r) => r.body), ['{"auto":true}', '{"auto":false}'])
    } finally {
      await close()
    }
  })

  test("a move of the channel from another tab is heard, and a check it overtook offers nothing it found nor says Up to date", async () => {
    daemon.set({ latest: "v0.2.0", candidate: CANDIDATE, settings: { ...daemon.settings(), checkForUpdates: false } })
    const { page, close } = await open("settings")
    try {
      await checkButton(page).waitFor()
      await until(() => checks().length === 1, "the load's automatic check")
      let answer = null
      await page.route("**/api/update/check", async (route) => { const response = await route.fetch(); answer = () => route.fulfill({ response }) })
      await checkButton(page).click()
      await until(() => answer !== null, "the daemon answered the press, from the stable channel")
      daemon.changeSettings({ releaseCandidates: true })
      await until(async () => (await candidates(page).getAttribute("aria-checked")) === "true", "the other tab's move heard")
      const seen = await everShown(page, "v0.2.0")
      await answer()
      await until(async () => (await checkButton(page).getAttribute("aria-busy")) === null, "the press ends")
      await page.waitForTimeout(300)
      assert.equal(await shownWords(line(page)), "Updates Check", "nothing found on the other channel, and no Up to date for a channel the press didn't check")
      assert.equal(await seen(), false, "the stable offer never stood")
      await page.unroute("**/api/update/check")
      await checkButton(page).click()
      await shown(page, `Updates Update v0.1.0 ${CANDIDATE} Release notes`, "the next press checks the candidates")
    } finally {
      await close()
    }
  })

  test("a candidate that runs is offered no older stable release once candidates are given up, and its own stable release is newer", async () => {
    daemon.set({ version: "v0.3.0-rc.1", latest: "v0.2.0", candidate: CANDIDATE, settings: { ...daemon.settings(), checkForUpdates: false, releaseCandidates: true } })
    const { page, close } = await open("settings")
    try {
      await checkButton(page).waitFor()
      await candidates(page).click()
      await savePreferences(page).click()
      await until(() => daemon.settings().releaseCandidates === false, "given up")
      await checkButton(page).click()
      await shown(page, "Updates Up to date Check", "v0.2.0 is older than what runs")
      daemon.set({ latest: "v0.3.0" })
      await checkButton(page).click()
      await shown(page, `Updates Update ${CANDIDATE} v0.3.0 Release notes`, "the candidate's own release")
    } finally {
      await close()
    }
  })

  test("saving the update channel keeps Retention's pick a draft, which its Save then stores beside the channel", async () => {
    updater({ found: FOUND })
    daemon.set({ candidate: CANDIDATE })
    const { page, close } = await open("settings")
    try {
      await updateButton(page).waitFor()
      const save = page.locator("button[data-control=settings]")
      await until(async () => (await picked(page)) === "30d", "the settings form")
      await retention(page, "90d").click()
      await candidates(page).click()
      await savePreferences(page).click()
      await shown(page, `Updates Update v0.1.0 ${CANDIDATE} Release notes`, "the candidate offered")
      await until(async () => (await candidates(page).getAttribute("aria-disabled")) === null, "the switch settles")
      assert.equal(await picked(page), "90d", "the pick stays")
      assert.equal(await save.isEnabled(), true, "Save still holds the pick")
      assert.equal(requests("PUT", "api/settings").length, 0, "the switch carried no Retention pick")
      await save.click()
      await until(() => daemon.settings().analyticsRetentionDays === 90, "Retention saves")
      const { analyticsRetentionDays, checkForUpdates, releaseCandidates } = daemon.settings()
      assert.deepEqual({ analyticsRetentionDays, checkForUpdates, releaseCandidates }, { analyticsRetentionDays: 90, checkForUpdates: true, releaseCandidates: true })
      assert.equal(await page.locator("[data-sonner-toast]").count(), 0, "no conflict")
    } finally {
      await close()
    }
  })

  test("on a coarse pointer, Check for updates owns a 44x44 hit area without overlapping Check now", async () => {
    updater()
    const { page, close } = await open("settings", { width: 390, height: 844, touch: true })
    try {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
      await checkButton(page).waitFor()
      /* A point off screen hits nothing, so the switch is brought into view first. */
      await page.locator("#check-for-updates").evaluate((box) => box.scrollIntoView({ block: "center" }))
      const res = await page.evaluate(() => {
        const box = document.querySelector("#check-for-updates")
        const check = document.querySelector("[data-slot=update-line] button")
        const br = box.getBoundingClientRect()
        const cr = check.getBoundingClientRect()
        const [bx, by] = [br.left + br.width / 2, br.top + br.height / 2]
        const owns = [[bx, by], [bx - 20, by], [bx + 20, by], [bx, by - 20], [bx, by + 20]].every(([x, y]) => {
          const hit = document.elementFromPoint(x, y)
          return Boolean(hit && box.contains(hit))
        })
        const checkHit = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2)
        return { owns, checkOk: Boolean(checkHit && check.contains(checkHit)), separate: by - (cr.top + cr.height / 2) >= 44 }
      })
      assert.deepEqual(res, { owns: true, checkOk: true, separate: true })
    } finally {
      await close()
    }
  })

  /** Whether each of `a` and `b` owns the 44px-tall band its hit area is, centred on it, at its centre and 20px over and under it,
   * and the two bands don't meet, one under the other or side by side. */
  const ownBands = (first, second) => first.evaluate((a, b) => {
    const band = (el) => { const r = el.getBoundingClientRect(); const y = r.top + r.height / 2; const h = Math.max(r.height, 44) / 2; return { x: r.left + r.width / 2, y, left: r.left, right: r.right, top: y - h, bottom: y + h } }
    const owns = (el) => { const { x, y } = band(el); return [y, y - 20, y + 20].every((at) => { const hit = document.elementFromPoint(x, at); return Boolean(hit && el.contains(hit)) }) }
    const [x, y] = [band(a), band(b)]
    return { owns: [owns(a), owns(b)], apart: x.bottom <= y.top || y.bottom <= x.top || x.right <= y.left || y.right <= x.left }
  }, second)

  test("on a coarse pointer, Retention's choices and the Discard and Save beside or under them, and the notes link and Update, own 44px hit areas that never meet", async () => {
    updater({ found: FOUND })
    const { page, close } = await open("settings", { width: 390, height: 844, touch: true })
    try {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
      await until(async () => (await picked(page).catch(() => null)) === "30d", "the settings form")
      await retention(page, "7d").click()
      const discard = page.getByRole("button", { name: "Discard", exact: true })
      const save = page.locator("button[data-control=settings]")
      await discard.waitFor()
      for (const [width, lines] of [[320, ["7d · 1y", "Discard · Save"]], [390, ["7d · 1y · Discard · Save"]]]) {
        await page.setViewportSize({ width, height: 844 })
        assert.deepEqual(await linesOf({ "7d": retention(page, "7d"), "1y": retention(page, "1y"), Discard: discard, Save: save }), lines, `${width} px`)
        for (const word of ["7d", "30d", "90d", "1y"]) {
          for (const [name, button] of [["Discard", discard], ["Save", save]]) {
            assert.deepEqual(await ownBands(retention(page, word), await button.elementHandle()), { owns: [true, true], apart: true }, `${width} px: ${word} and ${name}`)
          }
        }
      }
      const notes = line(page).getByRole("link", { name: /^Release notes for v0\.2\.0/ })
      await updateButton(page).waitFor()
      /* Hit-testing reads the viewport only: the Updates card stands below Analytics, past a phone's first screen. */
      await updateButton(page).scrollIntoViewIfNeeded()
      assert.deepEqual(await ownBands(notes, await updateButton(page).elementHandle()), { owns: [true, true], apart: true }, "notes and Update")
    } finally {
      await close()
    }
  })
})

describe("Settings' layout", () => {
  /** The part at the page's top inset, or, one too near the end to reach it, in sight with the page scrolled to its end. */
  const atTop = (page, part) => page.evaluate((part) => {
    const scroller = document.querySelector("[data-scroller]")
    const inset = parseFloat(getComputedStyle(document.getElementById(part)).scrollMarginTop)
    const gap = document.getElementById(part).getBoundingClientRect().top - scroller.getBoundingClientRect().top
    const end = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1
    return scroller.scrollTop > 0 && (Math.abs(gap - inset) <= 2 || (end && gap >= inset - 2 && gap < scroller.clientHeight))
  }, part)

  test("the cards stand in one column with no sections menu, wide or narrow", async () => {
    for (const width of [390, 1440]) {
      const { page, close } = await open("settings", { width, height: 700 })
      try {
        await page.locator("#about").getByText("v0.1.0", { exact: true }).waitFor()
        assert.equal(await page.locator("main nav").count(), 0, `${width}: no index`)
        const lefts = await page.locator("main [data-slot=card]").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().left)))
        assert.equal(new Set(lefts).size, 1, `${width}: one column`)
      } finally { await close() }
    }
  })

  test("a new API key's Discard and Save stand beside its field where they fit, and drop together", async () => {
    const { page, close } = await open("settings", { width: 768 })
    try {
      const part = page.locator("#unifi")
      await part.getByLabel("API key", { exact: true }).fill("k3y-one")
      const button = (name) => part.getByRole("button", { name, exact: true })
      const parts = { key: part.locator("[data-slot=input-group]"), Discard: button("Discard"), Save: button("Save") }
      for (const [width, lines] of [[768, ["key · Discard · Save"]], [390, ["key · Discard · Save"]], [320, ["key", "Discard · Save"]]]) {
        await page.setViewportSize({ width, height: 800 })
        assert.deepEqual(await linesOf(parts), lines, `${width} px`)
      }
    } finally { await close() }
  })

  test("a direct link brings its card to the page's top inset on a cold load and keeps it there as the cards above it read", async () => {
    for (const [width, part] of [[390, "resources"], [1440, "resources"], [390, "analytics"]]) {
      const { page, close } = await open(`settings#${part}`, { width, height: 700 })
      try {
        await page.locator("#about").getByText("v0.1.0", { exact: true }).waitFor()
        const at = () => atTop(page, part)
        await until(at, `${width}: ${part} at the top`)
        await page.reload()
        await page.locator("#about").getByText("v0.1.0", { exact: true }).waitFor()
        await until(at, `${width}: ${part} at the top after a reload`)
      } finally { await close() }
    }
  })

  test("a development build, which has no Updates card, leaves no part nor its gap", async () => {
    daemon.set({ version: "dev-7990743", release: null })
    const { page, close } = await open("settings")
    try {
      await page.locator("#about").getByText("dev-7990743", { exact: true }).waitFor()
      assert.equal(await page.locator("#updates").isVisible(), false)
    } finally {
      await close()
    }
  })

  test("About shows the kernel, what the console lacks, and apart from that what its probe couldn't tell", async () => {
    daemon.setCapabilities({
      kernel: "4.19.152",
      iptablesBackend: "legacy",
      base: { supported: false, missing: ["ip6tables"] },
      policyRouting: { supported: false },
      network: { supported: false, missing: ["xt_TPROXY"] },
      vpnClient: { supported: false, missing: ["wireguard", "xt_owner"] },
      gateway: { supported: false, indeterminate: true, missing: ["modprobe: timed out"] },
    })
    const { page, close } = await open("settings")
    try {
      const about = page.locator("#about")
      const rows = (slot) => about.locator(`[data-slot=${slot}] [data-feature]`).allInnerTexts().then((texts) => texts.map((text) => text.replace(/\s+/g, " ")))
      await about.locator("[data-slot=host-kernel]").getByText("4.19.152 · legacy", { exact: true }).waitFor()
      await about.locator("[data-slot=host-capabilities]").getByText("Unavailable on this console", { exact: true }).waitFor()
      assert.deepEqual(await rows("host-capabilities"), ["Firewall missing ip6tables", "Policy routing", "Network missing xt_TPROXY", "VPN Client missing wireguard, xt_owner"])
      await about.locator("[data-slot=host-unverified]").getByText("Not verified", { exact: true }).waitFor()
      assert.deepEqual(await rows("host-unverified"), ["UniFi OS modprobe: timed out"], "a probe's error isn't a missing module")

      daemon.setCapabilities({ ...ALL_CAPABILITIES, kernel: "6.8.0-142-generic", iptablesBackend: "nf_tables" })
      await about.locator("[data-slot=host-kernel]").getByText("6.8.0-142-generic · nf_tables", { exact: true }).waitFor()
      for (const slot of ["host-capabilities", "host-unverified"]) await about.locator(`[data-slot=${slot}]`).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  /** How About lays its facts and limits out, and Resources its totals: whether each value stands beside its name or under it, how far
   * off it is and on how many lines, where each starts, and what runs past the card or the page. */
  const aboutLayout = (page) => page.locator("#about").evaluate((about) => {
    /* What an element draws: its words but a screen reader's, or its skeleton. */
    const box = (el) => {
      const rects = [...el.querySelectorAll("[data-slot=skeleton]")].map((bone) => bone.getBoundingClientRect())
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        if (n.parentElement.closest(".sr-only")) continue
        const range = document.createRange()
        range.selectNodeContents(n)
        rects.push(...range.getClientRects())
      }
      const [left, top, right, bottom] = [Math.min(...rects.map((r) => r.left)), Math.min(...rects.map((r) => r.top)), Math.max(...rects.map((r) => r.right)), Math.max(...rects.map((r) => r.bottom))]
      return { left, top, right, bottom, height: bottom - top }
    }
    const pairs = (selector) => [...document.querySelectorAll(selector)].map((row) => {
      const [name, value] = [...row.children].map(box)
      if (!value) return { name: row.textContent, place: "alone" }
      const under = value.top >= name.bottom - 4
      return {
        name: row.children[0].textContent, place: under ? "under" : "beside", left: Math.round(name.left), valueLeft: Math.round(value.left),
        gap: Math.round(under ? value.top - name.bottom : value.left - name.right), oneLine: value.height < 2 * parseFloat(getComputedStyle(row.children[1]).fontSize),
      }
    })
    const card = about.querySelector("[data-slot=card-content]").getBoundingClientRect()
    return {
      facts: pairs("#about dl > div"), limits: pairs("#about [data-feature]"), totals: pairs("#resources button"),
      past: [...document.querySelectorAll("#about :is(dt, dd, [data-feature] > *), #resources button > :not(.sr-only)")].filter((el) => box(el).right > card.right - 15 || el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== "inline").map((el) => el.textContent),
      sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    }
  })
  /** The windows' widths, and where the facts' values stand in each. From 768px the sidebar takes its part. */
  const ABOUT_WIDTHS = [[320, "under"], [360, "beside"], [390, "beside"], [504, "beside"], [640, "under"], [768, "beside"], [900, "beside"], [1024, "under"], [1280, "under"], [1440, "under"]]
  const LACKING = {
    base: { supported: false, missing: ["ip6tables"] },
    policyRouting: { supported: false },
    network: { supported: false, missing: ["xt_TPROXY", "xt_socket"] },
    vpnClient: { supported: false, missing: ["wireguard", "xt_owner"] },
    gateway: { supported: false, indeterminate: true, missing: ["modprobe: timed out"] },
  }
  const ABOUTS = {
    "three facts": { facts: 3, set: () => daemon.setCapabilities({ ...ALL_CAPABILITIES, kernel: "5.4.213-ui-ipq5322", iptablesBackend: "nf_tables" }) },
    "no kernel": { facts: 2, set: () => {} },
    "an older Xray and the console's limits": { facts: 3, limits: 5, set: () => {
      daemon.set({ version: "v0.5.0-rc.1", release: "0123456789ab", core: { version: "26.10.31", running: "25.10.15" } })
      daemon.setCapabilities({ ...LACKING, kernel: "6.8.0-100-generic", iptablesBackend: "nf_tables" })
    } },
    "versions not known": { facts: 2, set: () => daemon.set({ core: { version: null, running: null }, readFails: { "api/update": Infinity } }) },
    "reads on their way": { facts: 2, waiting: true, set: () => {} },
  }
  for (const [name, { facts, limits = 0, waiting = false, set }] of Object.entries(ABOUTS)) {
    test(`About and Resources stand alike, each value by its name, at every width: ${name}`, async () => {
      set()
      await Promise.all(["en-US", "ru-RU"].flatMap((locale) => [true, false].map(async (touch) => {
        const { page, close } = await open(waiting ? "servers" : "settings", { width: touch ? 320 : 1440, locale, touch, noCheck: true })
        try {
          if (waiting) {
            await page.route(/\/api\/(state|update)$/, () => {})
            await page.goto(daemon.url + "settings")
            await page.locator("#about dd [data-slot=skeleton]").nth(1).waitFor()
          } else await until(async () => await page.locator("#about dd").count() === facts && await page.locator("#about [data-slot=skeleton]").count() === 0, "About's facts read")
          await page.locator("#resources button").nth(2).waitFor()
          for (const [width, place] of ABOUT_WIDTHS.filter(([width]) => width < 480 === touch)) {
            await page.setViewportSize({ width, height: 900 })
            const at = `${locale} at ${width}px`
            await until(async () => { const { facts, totals } = await aboutLayout(page); return [...facts, ...totals].every((fact) => fact.place === place) }, `the values ${place} their names, ${at}`)
            const shown = await aboutLayout(page)
            assert.deepEqual([shown.facts.length, shown.totals.length, shown.limits.length], [facts, 3, limits], at)
            assert.deepEqual([shown.past, shown.sideways], [[], false], `nothing runs past the card, ${at}`)
            for (const fact of [...shown.facts, ...shown.totals]) {
              assert.ok(fact.oneLine, `${fact.name}'s value on one line, ${at}`)
              assert.ok(fact.gap <= (place === "under" ? 14 : 56), `${fact.name} ${fact.gap}px from its value, ${at}`)
              if (place === "under") assert.equal(fact.valueLeft, fact.left, `${fact.name}'s value starts where it does, ${at}`)
            }
            if (place === "beside") assert.equal(new Set([...shown.facts, ...shown.totals].map((fact) => fact.valueLeft)).size, 1, `both cards' values share a column, ${at}`)
            const lefts = shown.totals.map((total) => total.left)
            assert.equal(new Set(lefts).size, width >= 640 && place === "under" ? 3 : 1, `three columns or a row each, ${at}`)
            assert.deepEqual(shown.facts.map((fact) => fact.left), lefts.slice(0, facts), `the facts stand under Resources' totals, ${at}`)
            const worded = shown.limits.filter((limit) => limit.place !== "alone")
            assert.ok(worded.every((limit) => limit.place === (width < 480 ? "under" : "beside")), `each limit's words ${at}: ${JSON.stringify(worded)}`)
          }
        } finally {
          await close()
        }
      })))
    })
  }

  test("Resources' totals land where their skeletons stood", async () => {
    const { page, close } = await open("servers")
    try {
      let answer
      const held = new Promise((done) => { answer = done })
      await page.route("**/api/resources", async (route) => { await held; await route.continue() })
      await page.goto(daemon.url + "settings")
      const cells = (selector) => page.locator(selector).evaluateAll((els) => els.map((el) => { const { x, y, width, height } = el.getBoundingClientRect(); return [x, y, width, height].map(Math.round) }))
      const at = async (selector) => {
        const shown = []
        for (const width of [1440, 768, 320]) {
          await page.setViewportSize({ width, height: 900 })
          await page.locator("#resources").scrollIntoViewIfNeeded()
          shown.push(await page.locator("#resources").evaluate((el) => el.getBoundingClientRect().y).then(async (top) => (await cells(selector)).map(([x, y, ...size]) => [x, y - Math.round(top), ...size])))
        }
        return shown
      }
      await page.locator("#about dd").nth(1).waitFor()
      const bones = await at("#resources [aria-hidden] > div")
      assert.deepEqual(bones.map((row) => row.length), [3, 3, 3])
      answer()
      await page.locator("#resources button").nth(2).waitFor()
      assert.deepEqual(await at("#resources button"), bones)
    } finally {
      await close()
    }
  })

  test("About's facts are terms and their definitions", async () => {
    daemon.setCapabilities({ ...ALL_CAPABILITIES, kernel: "5.4.213-ui-ipq5322", iptablesBackend: "legacy" })
    const { page, close } = await open("settings")
    try {
      const about = page.locator("#about")
      await about.locator("[data-slot=host-kernel]").waitFor()
      assert.deepEqual(await about.getByRole("term").allInnerTexts(), ["sidegate", "Xray", "Kernel"])
      assert.deepEqual((await about.getByRole("definition").allInnerTexts()).slice(1), ["v26.10.31", "5.4.213-ui-ipq5322 · legacy"])
    } finally {
      await close()
    }
  })
})
