// The page end to end against the fake daemon: Settings and updates.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { servePage, daemon, nav, open, requests, shownWords, tile, toast, toneOf, until } from "./page-harness.mjs"

servePage()

describe("Settings", () => {
  const retention = (page, word) => page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio", { name: word, exact: true })
  const picked = async (page) => (await page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio", { checked: true }).innerText()).trim()
  const settingsSave = (page) => page.locator("button[data-control=settings]")
  const settingsRead = (page) => until(async () => (await picked(page)) === "30d", "the settings form")
  /** A control's ground as drawn over the page, once its transitions end: its colour, how saturated and light it is, and its words'
   * contrast on it and their weight. */
  const drawn = (locator) => locator.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})))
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
      const field = part.getByLabel("API key")
      const save = part.getByRole("button", { name: "Save", exact: true })
      let cut = true
      await page.route("**/api/unifi/key", (r) => (cut ? r.abort() : r.continue()))
      await field.fill("k3y-one")
      await save.click()
      await page.clock.fastForward(31_000)
      const said = toast(page, "timed out")
      await said.waitFor()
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

  /** Key `k3y-one` gets no answer, the field unlocks, `between` runs, then `k3y-two` is typed and the first key's Retry is pressed,
   * which UniFi `answer`s. Returns the field, its Save and the toast that refusal is. */
  async function earlierKeyRetried(page, answer, between = async () => {}) {
    const part = () => page.locator("#unifi")
    let cut = true
    await page.route("**/api/unifi/key", (r) => (cut ? r.abort() : r.continue()))
    await part().getByLabel("API key").fill("k3y-one")
    await part().getByRole("button", { name: "Save", exact: true }).click()
    await page.clock.fastForward(31_000)
    const said = toast(page, "timed out")
    await said.waitFor()
    await until(async () => (await part().getByLabel("API key").getAttribute("readonly")) === null, "the field the reader's again")
    await between()
    await part().getByLabel("API key").fill("k3y-two")
    daemon.set({ unifiKeyAnswer: answer })
    cut = false
    await said.getByRole("button", { name: "Retry" }).click()
    await until(() => requests("PUT", "api/unifi/key").some((r) => r.status === 422), "the daemon refuses the first key")
    const refused = page.locator("[data-sonner-toast]").filter({ hasText: /^API key/ }).filter({ hasNotText: "timed out" })
    return { field: part().getByLabel("API key"), save: part().getByRole("button", { name: "Save", exact: true }), refused, line: part().locator("[data-slot=field-error]") }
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
        await part.getByLabel("API key").fill("k3y-one")
        const release = daemon.holdReads("api/state")
        daemon.changeSlot("eu", { name: "EU 2" }, { announce: false })
        await part.getByRole("button", { name: "Save", exact: true }).click()
        await until(() => requests("PUT", "api/unifi/key").some((r) => r.status === 422), "UniFi's answer, at a revision the view hasn't reached")
        assert.equal(await part.getByRole("button", { name: "Save", exact: true }).getAttribute("aria-busy"), "true", "the field waits for the view")
        await nav(page).getByRole("link", { name: /All servers/ }).click()
        await page.waitForURL(/\/servers$/)
        release()
        const said = page.locator("[data-sonner-toast]").filter({ hasText: /^API key/ })
        await said.waitFor()
        assert.ok(!(await said.innerText()).includes("k3y"), "the toast names no key")
        await nav(page).getByRole("link", { name: "Settings" }).click()
        await page.waitForURL(/\/settings$/)
        await part.getByLabel("API key").waitFor()
        assert.equal(await part.locator("[data-slot=field-error]").count(), 0, "no line under a field that holds no key")
        assert.equal(await part.getByLabel("API key").inputValue(), "")
      } finally {
        await close()
      }
    })
  }

  test("17. a save with no answer for 30 s ends with the toast's Retry, the form editable again, and Retry sends the same save under its key, keeping what was picked since", async () => {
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
      const said = toast(page, "timed out")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "Settings timed out Retry")
      await retention(page, "7d").click()
      down = false
      await said.getByRole("button", { name: "Retry" }).click()
      await until(() => daemon.settings().analyticsRetentionDays === 90, "Retry lands the save, without what was picked since")
      assert.equal(new Set(requests("PUT", "api/settings").map((r) => r.idempotencyKey)).size, 1, "under the key every attempt had")
      await until(async () => (await settingsSave(page).isEnabled()) && (await picked(page)) === "7d", "what was picked since stays, to be saved")
    } finally {
      await close()
    }
  })

  test("17. Retention left after its Save's no answer finds its pick and Request timed out when Settings open again; left after a 429 it is what is stored", async () => {
    const { page, close } = await open("settings", { clock: true })
    try {
      await settingsRead(page)
      let answer = "none"
      await page.route("**/api/settings", (r) => (r.request().method() !== "PUT" ? r.continue() : answer === "none" ? r.abort()
        : r.fulfill({ status: 429, contentType: "text/html", body: "<h1>429 Too Many Requests</h1>" })))
      await retention(page, "90d").click()
      await settingsSave(page).click()
      await page.clock.fastForward(31_000)
      await toast(page, "timed out").waitFor()
      await nav(page).getByRole("link", { name: "Events" }).click()
      await page.waitForURL(/\/events$/)
      await page.clock.fastForward(1_000)
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await until(async () => (await picked(page)) === "90d", "the pick kept")
      await page.getByText("Request timed out", { exact: true }).waitFor()

      await retention(page, "7d").click()
      answer = "429"
      await settingsSave(page).click()
      await toast(page, "HTTP 429").waitFor()
      await nav(page).getByRole("link", { name: "Events" }).click()
      await page.waitForURL(/\/events$/)
      await page.clock.fastForward(1_000)
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await until(async () => (await picked(page)) === "30d", "a 429 reached nothing, so leaving drops the pick")
    } finally {
      await close()
    }
  })

  test("17. a Save with nothing to save is plainly off, a softer muted ground inside a dashed edge and the muted words at full strength 5.5:1 on it, in either theme, never the primary at half nor a secondary button", async () => {
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("settings", { theme })
      try {
        await settingsRead(page)
        const drawn = await settingsSave(page).evaluate((el) => {
          const probe = document.createElement("span")
          probe.style.cssText = "background-color: color-mix(in oklch, var(--muted) 55%, var(--background)); color: var(--muted-foreground); border: 1px dashed color-mix(in oklab, var(--border) 90%, var(--foreground) 15%)"
          const secondary = document.createElement("span")
          secondary.style.cssText = "background-color: var(--secondary)"
          document.body.append(secondary)
          document.body.append(probe)
          const want = getComputedStyle(probe)
          const got = getComputedStyle(el)
          /* A colour as the screen draws it, read back off a canvas, and its contrast as WCAG has it. */
          const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
          const lum = (colour) => {
            paint.clearRect(0, 0, 1, 1)
            paint.fillStyle = colour
            paint.fillRect(0, 0, 1, 1)
            const [r, g, b] = [...paint.getImageData(0, 0, 1, 1).data].map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
            return 0.2126 * r + 0.7152 * g + 0.0722 * b
          }
          const [a, b] = [lum(got.color), lum(got.backgroundColor)]
          const out = {
            disabled: el.disabled, opacity: got.opacity, ground: got.backgroundColor === want.backgroundColor, ink: got.color === want.color,
            edge: [got.borderTopStyle, got.borderTopWidth, got.borderTopColor === want.borderTopColor], secondary: got.backgroundColor === getComputedStyle(secondary).backgroundColor,
            contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 5.5,
          }
          probe.remove()
          secondary.remove()
          return out
        })
        assert.deepEqual(drawn, { disabled: true, opacity: "1", ground: true, ink: true, edge: ["dashed", "1px", true], secondary: false, contrast: true }, theme)
      } finally {
        await close()
      }
    }
  })

  test("17. on a phone every control of Settings is 40 px tall, an icon button 40 px square, and Check for updates' words tick its box from a 40 px line", async () => {
    const { page, close } = await open("settings", { width: 360, touch: true })
    try {
      await settingsRead(page)
      const main = page.locator("[data-slot=main]")
      const size = async (el) => { const box = await el.boundingBox(); return [box.width, box.height] }
      for (const [what, el] of [["Save", settingsSave(page)], ["30d", retention(page, "30d")]]) {
        assert.equal((await size(el))[1], 40, what)
      }
      assert.ok((await size(main.locator("[data-slot=input-group]")))[1] >= 40, "the key's frame")
      assert.ok((await size(main.getByLabel("API key")))[1] >= 40, "the key's field itself, inside its frame's edge")
      for (const [what, el] of [["Open UniFi", main.getByRole("link", { name: "Open UniFi" })], ["WAN", page.getByRole("button", { name: /^WAN / })], ["Theme", page.getByRole("button", { name: "Theme" })]]) {
        assert.deepEqual(await size(el), [40, 40], what)
      }
      const words = main.locator("label", { hasText: "Check for updates" })
      assert.equal((await size(words))[1], 40)
      const box = page.getByRole("checkbox", { name: "Check for updates" })
      assert.deepEqual(await box.evaluate((el) => { const r = el.getBoundingClientRect(); return [r.width, r.height] }), [40, 40], "the box's press is 40 px square")
      const was = await box.isChecked()
      await words.tap()
      await until(async () => (await box.isChecked()) !== was, "a tap on the words ticks the box")
      await box.tap()
      await until(async () => (await box.isChecked()) === was, "a tap on the box ticks it back")
      const choices = await page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))
      for (const [i, c] of choices.entries()) {
        assert.ok(c.width >= 44 && c.height >= 40, `choice ${i} is ${c.width}x${c.height}`)
        if (i > 0) assert.equal(Math.round(c.left - choices[i - 1].right), 8, `choice ${i} stands 8 px off the one before`)
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "nothing runs off the side")
    } finally {
      await close()
    }
  })

  test("17. Retention sits flush beside Save: each choice as wide as the others and as tall as Save, on its line, its pick a violet tint that never outshines Save", async () => {
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("settings", { theme })
      try {
        await settingsRead(page)
        const choices = await page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON()))
        const save = await settingsSave(page).evaluate((el) => el.getBoundingClientRect().toJSON())
        assert.equal(choices.length, 4)
        assert.ok(choices.every((c) => Math.abs(c.width - choices[0].width) < 0.5), `equal widths: ${choices.map((c) => c.width)}`)
        assert.ok(choices.every((c) => c.height === save.height && c.top === save.top), "as tall as Save, on its line")
        /* Save takes its primary once there is something to save; the pointer leaves, so neither is hovered. */
        await retention(page, "7d").click()
        await page.mouse.move(0, 0)
        const [pick, saved] = [await drawn(retention(page, "7d")), await drawn(settingsSave(page))]
        assert.ok(pick.chroma < saved.chroma / 2, `${theme}: the pick's ground (${pick.ground}) is far less saturated than Save's (${saved.ground})`)
        assert.ok(pick.ratio >= (theme === "light" ? 5.5 : 8), `${theme}: the pick's words read ${pick.ratio.toFixed(2)}:1`)
        assert.equal(pick.weight, "600", `${theme}: the pick's words are semibold`)
        await retention(page, "7d").hover()
        const hovered = await drawn(retention(page, "7d"))
        assert.ok(hovered.chroma > pick.chroma, `${theme}: the hovered pick's tint deepens (${pick.ground} → ${hovered.ground}), never washes out`)
        assert.ok(hovered.ratio >= (theme === "light" ? 5 : 7.5), `${theme}: the hovered pick's words read ${hovered.ratio.toFixed(2)}:1`)
        await settingsSave(page).hover()
        const saveHovered = await drawn(settingsSave(page))
        assert.ok(saveHovered.lum < saved.lum, `${theme}: Save goes darker under the pointer, never paler`)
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

  test("17. Retention's label says what its dot means, as Refresh's says Default, once what is stored is read", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      const label = page.locator("[data-slot=field-label]", { hasText: "Retention" })
      assert.equal((await label.innerText()).replace(/\s+/g, " ").trim(), "Retention Saved")
      assert.equal(await label.locator("[data-slot=saved-mark]").count(), 1, "the dot the stored choice carries")
      assert.equal(await toneOf(label.getByText("Saved", { exact: true })), "muted")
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

  test("17. About names sidegate's version as the build says it, a release's tag or a checkout's, and a failed read of it is the cross whose card retries", async () => {
    const about = (page) => page.locator("main [data-slot=card]").filter({ has: page.getByText("About", { exact: true }) })
    for (const version of ["v0.1.0", "dev-7990743"]) {
      daemon.set({ version, release: version === "v0.1.0" ? "0123456789ab" : null })
      const { page, close } = await open("settings")
      try {
        const shown = about(page).getByText(version, { exact: true })
        await shown.waitFor()
        assert.equal(await shownWords(shown.locator("xpath=ancestor::*[@data-slot='update-line']/..")), `sidegate ${version}`)
        assert.equal(await toneOf(shown), "plain")
      } finally {
        await close()
      }
    }
    daemon.set({ version: "v0.1.0", release: "0123456789ab", readFails: { "api/update": 1 } })
    const { page, close } = await open("settings", { noCheck: true })
    try {
      await about(page).getByRole("button", { name: "Version: HTTP 502" }).click()
      await page.locator("[data-radix-popper-content-wrapper]").getByRole("button", { name: "Retry" }).click()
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

  /** A style of an element as drawn once its transitions have ended. */
  const settled = (locator, property) => locator.evaluate(async (el, p) => {
    await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})))
    return getComputedStyle(el)[p]
  }, property)

  test("17. Retention marks the stored choice with its dot, whatever is picked, and while the pick differs Cancel after Save takes it back", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      const cancel = page.getByRole("button", { name: "Cancel", exact: true })
      const dotOn = async () => (await page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio").filter({ has: page.locator("[data-slot=saved-mark]") }).innerText()).trim()
      assert.equal(await dotOn(), "30d", "the stored choice")
      assert.equal(await cancel.count(), 0, "nothing to take back")
      const save = await settingsSave(page).boundingBox()
      await retention(page, "7d").click()
      await cancel.waitFor()
      assert.equal(await dotOn(), "30d", "the dot stays on what is stored")
      assert.equal(await cancel.getAttribute("data-variant"), "outline")
      const [moved, after] = [await settingsSave(page).boundingBox(), await cancel.boundingBox()]
      assert.deepEqual([moved.x, moved.y], [save.x, save.y], "Save stays where it was")
      assert.ok(after.x > moved.x, "Cancel after Save")
      await cancel.click()
      await until(async () => (await picked(page)) === "30d", "Cancel takes the pick back")
      assert.equal(await cancel.count(), 0)
      assert.equal(await settingsSave(page).isDisabled(), true)
    } finally {
      await close()
    }
  })

  test("17. Retention is a radio group: an arrow key moves to the next choice and picks it", async () => {
    const { page, close } = await open("settings")
    try {
      await settingsRead(page)
      await retention(page, "30d").focus()
      await page.keyboard.press("ArrowRight")
      await until(async () => (await picked(page)) === "90d", "ArrowRight picks 90d")
      assert.equal(await page.evaluate(() => document.activeElement?.innerText?.trim()), "90d", "the focus with the pick")
      await page.keyboard.press("ArrowLeft")
      await until(async () => (await picked(page)) === "30d", "ArrowLeft picks 30d back")
      await page.keyboard.press("End")
      await until(async () => (await picked(page)) === "1y", "End picks the last")
      assert.equal(await settingsSave(page).isDisabled(), false, "a pick to save")
    } finally {
      await close()
    }
  })

  test("17. in either theme a press shows while it is held: Save pressed is darker than Save hovered, a picked choice hovered is off its rest, and Cancel, an outline button, answers the pointer", async () => {
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("settings", { theme })
      try {
        await settingsRead(page)
        await retention(page, "90d").click()
        await page.mouse.move(0, 0)
        const chosen = retention(page, "90d")
        const rest = await settled(chosen, "backgroundColor")
        await chosen.hover()
        assert.notEqual(await settled(chosen, "backgroundColor"), rest, `${theme}: the picked choice hovered`)
        const save = settingsSave(page)
        await save.hover()
        const hovered = await settled(save, "backgroundColor")
        await page.mouse.down()
        const pressed = await settled(save, "backgroundColor")
        const shadow = await save.evaluate((el) => getComputedStyle(el).boxShadow)
        await page.mouse.move(0, 0)
        await page.mouse.up()
        assert.notEqual(pressed, hovered, `${theme}: Save pressed is not Save hovered`)
        assert.match(shadow, /inset/, `${theme}: it sinks`)
        const cancel = page.getByRole("button", { name: "Cancel", exact: true })
        const at = await settled(cancel, "backgroundColor")
        await cancel.hover()
        assert.notEqual(await settled(cancel, "backgroundColor"), at, `${theme}: Cancel hovered`)
      } finally {
        await close()
      }
    }
  })

  test("17. every control's focus is one solid 2 px ring 2 px off it, in the ring's colour, 4.5:1 off the page in either theme", async () => {
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("settings", { theme })
      try {
        await settingsRead(page)
        const main = page.locator("[data-slot=main]")
        const controls = [
          ["Theme", page.getByRole("button", { name: "Theme" }), null],
          ["30d", retention(page, "30d"), null],
          ["the key's field", main.getByLabel("API key"), main.locator("[data-slot=input-group]")],
          ["Check for updates", page.getByRole("checkbox", { name: "Check for updates" }), null],
          ["Open UniFi", main.getByRole("link", { name: "Open UniFi" }), null],
        ]
        for (const [what, control, ringed] of controls) {
          await page.keyboard.press("Shift")
          await control.focus()
          const ring = await (ringed ?? control).evaluate(async (el) => {
            /* Read as drawn once the ring's transition has ended. */
            await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => {})))
            const s = getComputedStyle(el)
            const probe = document.createElement("span")
            probe.style.color = "var(--ring)"
            document.body.append(probe)
            const want = getComputedStyle(probe).color
            probe.remove()
            const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
            const lum = (colour) => {
              paint.fillStyle = colour
              paint.fillRect(0, 0, 1, 1)
              const [r, g, b] = [...paint.getImageData(0, 0, 1, 1).data].map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
              return 0.2126 * r + 0.7152 * g + 0.0722 * b
            }
            const [a, b] = [lum(s.outlineColor), lum(getComputedStyle(document.body).backgroundColor)]
            return { style: s.outlineStyle, width: s.outlineWidth, offset: s.outlineOffset, colour: s.outlineColor === want, contrast: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5 }
          })
          assert.deepEqual(ring, { style: "solid", width: "2px", offset: "2px", colour: true, contrast: true }, `${theme}: ${what}`)
        }
      } finally {
        await close()
      }
    }
  })

  test("17. on a phone the key's field itself, not only its frame, is a full 40 px inside the frame's edge", async () => {
    const { page, close } = await open("settings", { width: 360, touch: true })
    try {
      await settingsRead(page)
      const main = page.locator("[data-slot=main]")
      const [field, frame] = [await main.getByLabel("API key").boundingBox(), await main.locator("[data-slot=input-group]").boundingBox()]
      assert.ok(frame.height >= 40, `the frame is ${frame.height} px`)
      assert.ok(field.height >= 40, `the field is ${field.height} px`)
      assert.equal(field.y - frame.y, 1, "the field fills the frame inside its 1 px edge")
      assert.equal(frame.height - field.height, 2)
    } finally {
      await close()
    }
  })

  test("17. on a phone Retention's Save is on a line of its own under the choices, at its start, and stays put as Cancel comes after it", async () => {
    const { page, close } = await open("settings", { width: 360, touch: true })
    try {
      await settingsRead(page)
      const group = page.getByRole("radiogroup", { name: "Retention" })
      const box = async (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom } })
      const [choices, rest] = [await box(group), await box(settingsSave(page))]
      assert.ok(rest.y >= choices.bottom + 8, `Save is 8 px or more under the choices: ${rest.y - choices.bottom}`)
      assert.equal(Math.round(rest.x), Math.round(choices.x), "Save starts where the choices do")
      await retention(page, "7d").click()
      const cancel = page.getByRole("button", { name: "Cancel", exact: true })
      await cancel.waitFor()
      assert.deepEqual(await box(settingsSave(page)), rest, "Save stays where it was as Cancel comes")
      const after = await box(cancel)
      assert.ok(after.x >= rest.right + 8 && Math.round(after.y) === Math.round(rest.y), "Cancel after Save on its line")
    } finally {
      await close()
    }
  })

  test("17. Retention's Cancel gives the keys to the choice it took the pick back to", async () => {
    for (const width of [1280, 360]) {
      const { page, close } = await open("settings", { width, touch: width < 640 })
      try {
        await settingsRead(page)
        await retention(page, "90d").click()
        await page.getByRole("button", { name: "Cancel", exact: true }).click()
        await until(async () => (await picked(page)) === "30d", "the pick is back")
        const focused = await page.evaluate(() => [document.activeElement?.getAttribute("role"), document.activeElement?.getAttribute("aria-checked"), document.activeElement?.innerText.trim()])
        assert.deepEqual(focused, ["radio", "true", "30d"], `${width} px`)
      } finally {
        await close()
      }
    }
  })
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
  const checkButton = (page) => button(page, "Check for updates")
  const confirm = (page) => page.getByRole("alertdialog", { name: "Update to v0.2.0?" })
  const mark = (page) => page.getByRole("img", { name: "Update to v0.2.0" })
  const card = (page) => page.locator("[data-radix-popper-content-wrapper]")
  const presses = () => requests("POST", "api/update")
  const checks = () => requests("POST", "api/update/check")
  const retention = (page, word) => page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio", { name: word, exact: true })
  const picked = async (page) => (await page.getByRole("radiogroup", { name: "Retention" }).getByRole("radio", { checked: true }).innerText()).trim()
  const unplugged = (page) => page.getByRole("button", { name: /^Gateway unreachable/ })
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

  test("17. a newer release is the mark on Settings, at 390 on Menu too beside the outage dot, and About's arrow, notes and Update in place of Check; the mark adds no word", async () => {
    updater({ found: FOUND })
    const aurora = daemon.source("aurora")
    daemon.set({ sources: new Map([["aurora", { ...aurora, origin: { ...aurora.origin, provider: { ...aurora.origin.provider, quota: { ...aurora.origin.provider.quota, expires: ago(-71) } } } }]]) })
    for (const width of [1280, 390]) {
      const { page, close } = await open("settings", { width, touch: width < 768 })
      try {
        await updateButton(page).waitFor()
        assert.equal(await shownWords(line(page)), "v0.1.0 v0.2.0 Update")
        assert.equal((await line(page).textContent()).replace(/\s+/g, " "), "Running v0.1.0, newer v0.2.0Update")
        assert.equal(await toneOf(line(page).getByText("v0.2.0")), "muted")
        assert.equal(await line(page).getByRole("link", { name: "Notes for v0.2.0" }).getAttribute("href"), "https://example.test/OWNER/sidegate/releases/tag/v0.2.0")
        assert.equal(await checkButton(page).count(), 0, "no check while one is offered")
        const size = await updateButton(page).boundingBox()
        const room = await line(page).boundingBox()
        if (width < 768) {
          assert.deepEqual([size.height, size.width], [40, room.width], "a line of its own, 40 px tall, as every control on a phone")
          const menu = page.getByRole("button", { name: "Menu, update to v0.2.0" })
          const [disc, dot] = await menu.evaluate((b) => ["svg[role=img]", "span.size-1\\.5"].map((q) => b.querySelector(q).getBoundingClientRect().toJSON()))
          assert.ok(dot.bottom <= disc.top || dot.left >= disc.right, `the dot and the mark don't meet: ${JSON.stringify([dot, disc])}`)
          await menu.tap()
          await page.getByRole("dialog").getByRole("link", { name: "Settings" }).getByRole("img", { name: "Update to v0.2.0" }).waitFor()
        } else {
          assert.ok(size.height === 28 && room.height === 28, `Update is Save's 28 px, the line's own: ${size.height}, ${room.height}`)
          assert.equal(await updateButton(page).getAttribute("data-variant"), "default", "the page's one call to act, in the primary")
          const entry = nav(page).getByRole("link", { name: "Settings" })
          assert.equal(await entry.getByRole("img", { name: "Update to v0.2.0" }).count(), 1)
          assert.equal((await entry.innerText()).trim(), "Settings")
          await nav(page).getByRole("link", { name: "Dashboard" }).click()
          await tile(page, "EU").waitFor()
          assert.equal(await mark(page).count(), 1, "on every tab")
        }
      } finally {
        await close()
      }
    }
  })

  test("17. at 360 px About's 40 px presses stand 8 px or more apart: Notes, Update and Check for updates", async () => {
    updater({ found: FOUND })
    const { page, close } = await open("settings", { width: 360, touch: true })
    try {
      await updateButton(page).waitFor()
      const boxes = await Promise.all([line(page).getByRole("link", { name: "Notes for v0.2.0" }), updateButton(page), page.getByRole("checkbox", { name: "Check for updates" })].map((l) => l.boundingBox()))
      assert.deepEqual(boxes.map((b) => b.height), [40, 40, 40], "each 40 px tall")
      const gaps = boxes.slice(1).map((b, i) => Math.round(b.y - (boxes[i].y + boxes[i].height)))
      assert.ok(gaps.every((g) => g >= 8), `gaps: ${gaps.join(", ")}`)
    } finally {
      await close()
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
          assert.equal(await shownWords(confirm(page)), restartsCore ? "Update to v0.2.0? All slots will disconnect briefly. Cancel Update" : "Update to v0.2.0? Cancel Update")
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
    const { page, close } = await open("settings", { clock: true })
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
      assert.deepEqual(await running(), [true, "true", 1, "v0.1.0 v0.2.0 Update"])
      assert.equal(await checkButton(page).count(), 0)
      await nav(page).getByRole("link", { name: "Events" }).click()
      for (let i = 0; i < 3; i++) {
        const before = reads()
        await page.clock.fastForward(2_000)
        await until(() => reads() > before, "the next read, on another tab")
      }
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await updateButton(page).waitFor()
      assert.deepEqual(await running(), [true, "true", 1, "v0.1.0 v0.2.0 Update"])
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
          assert.equal(await shownWords(line(page)), "v0.1.0 v0.2.0 Update")
          daemon.endUpdate({ outcome: "landed" })
        }
        daemon.set(NEW)
        daemon.start()
        await until(async () => (await loads(page).catch(() => null)) === "reload", "the tab reloaded itself", 20_000)
        await unplugged(page).waitFor({ state: "detached" })
        await mark(page).waitFor({ state: "detached" })
        if (path === "") await nav(page).getByRole("link", { name: "Settings" }).click()
        await checkButton(page).waitFor()
        assert.equal(await shownWords(line(page)), "v0.2.0")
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
    ["a key typed", "settings", (page) => page.getByLabel("API key").fill("k3y"), async (page) => assert.equal(await page.getByLabel("API key").inputValue(), "k3y")],
    ["a name typed", "sources/aurora", async (page) => {
      await page.getByRole("button", { name: /^Rename / }).click()
      await page.getByLabel(/^Name of /).fill("Boreal")
    }, async (page) => assert.equal(await page.getByLabel(/^Name of /).inputValue(), "Boreal")],
    ["a write out", "settings", async (page) => {
      await page.route("**/api/settings/check-for-updates", () => {})
      await page.getByRole("checkbox", { name: "Check for updates" }).click()
    }, async (page) => assert.equal(await page.getByRole("checkbox", { name: "Check for updates" }).isChecked(), false)],
  ]) {
    test(`17. a page with ${what} isn't reloaded: a toast names the release that came back and its Reload does it`, async () => {
      const { page, close } = await open(path)
      try {
        await edit(page)
        await restart(page, NEW)
        const said = toast(page, "v0.2.0")
        await said.waitFor({ timeout: 20_000 })
        assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "v0.2.0 Reload")
        assert.equal(await said.locator("[data-toast=ok]").count(), 1)
        assert.equal(await said.getByRole("button", { name: "Dismiss" }).count(), 1, "it stays until pressed or dismissed")
        await unplugged(page).waitFor({ state: "detached" })
        assert.equal(await loads(page), "navigate")
        await kept(page)
        if (path === "settings") {
          await line(page).getByText("v0.2.0", { exact: true }).waitFor()
          assert.equal(await checkButton(page).count(), 1, "About is the new daemon's")
        }
        await said.getByRole("button", { name: "Reload" }).click()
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
      await page.getByLabel("API key").fill("k3y")
      await page.getByLabel("API key").fill("")
      await restart(page, NEW)
      await until(async () => (await loads(page).catch(() => null)) === "reload", "reloaded", 20_000)
    } finally {
      await close()
    }
  })

  const FAILED = [
    ["refused", null, "Refused"], ["rolledBack", null, "Rolled back"], ["failed", "noStart", "Failed to start"], ["failed", "stopped", "Stopped"], ["failed", "moved", "Changed in another tab"],
    ["failed", "planChanged", "Release changed"], ["failed", "notNewer", "Nothing newer"], ["failed", "noRoom", "Not enough space on /data"], ["failed", "downloadFailed", "Download failed"],
    ["failed", "checksum", "Checksum mismatch"], ["failed", "wrongRelease", "Wrong release"],
  ]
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
        assert.equal(await shownWords(line(page)), "v0.1.0 v0.2.0")
        await cross.click()
        assert.equal(await shownWords(card(page)), `${words} Retry`)
        if (words !== "Rolled back") continue
        updater({ found: { ...FOUND, restartsCore: true }, last: last(outcome, reason) })
        await page.reload()
        await cross.click()
        await card(page).getByRole("button", { name: "Retry" }).click()
        await confirm(page).getByText("All slots will disconnect briefly.").waitFor()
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
      assert.equal(await cut.evaluate((b) => getComputedStyle(b).color), await page.evaluate(() => { const x = document.body.appendChild(Object.assign(document.createElement("i"), { className: "text-warning" })); const c = getComputedStyle(x).color; x.remove(); return c }))
      updater({ found: FOUND, last: last("putBackFailed") })
      const needed = button(page, "Update: Recovery needed")
      await needed.waitFor()
      assert.equal(await updateButton(page).isEnabled(), true)
      await needed.click()
      assert.equal(await shownWords(card(page)), "Recovery needed")
      assert.equal(await card(page).getByRole("link", { name: "Open recovery guide" }).getAttribute("href"), "https://example.test/OWNER/sidegate/blob/v0.1.0/docs/operate.md")
      await page.keyboard.press("Escape")
      daemon.set(NEW)
      updater({ last: last("landedWithError") })
      await page.reload()
      const untidy = button(page, "Update: Cleanup failed")
      await untidy.click()
      assert.equal(await shownWords(card(page)), "Cleanup failed")
      assert.equal(await shownWords(line(page)), "v0.2.0")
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
      assert.equal(await shownWords(line(page)), "v0.1.0")
      assert.equal(await mark(page).count(), 0)
      await page.reload()
      await updateButton(page).waitFor()
      assert.equal(await shownWords(line(page)), "v0.1.0 v0.3.0 Update")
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
      await toast(page, "timed out").waitFor()
      assert.equal((await toast(page, "timed out").innerText()).replace(/\s+/g, " ").trim(), "Update timed out")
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

  test("17. Check is Pending until what it found is shown; found nothing newer, it is as it was, a failure is the muted mark beside it, and it always fetches", async () => {
    daemon.set({ settings: { ...daemon.settings(), checkForUpdates: false } })
    const { page, close } = await open("settings")
    try {
      await checkButton(page).waitFor()
      let answer
      const held = new Promise((done) => { answer = done })
      await page.route("**/api/update/check", async (r) => { await held; await r.continue() })
      await checkButton(page).click()
      await until(async () => (await checkButton(page).getAttribute("aria-busy")) === "true", "Pending")
      assert.equal(await checkButton(page).isDisabled(), true)
      answer()
      await until(() => checkButton(page).isEnabled(), "answered")
      await page.unroute("**/api/update/check")
      assert.equal(await shownWords(line(page)), "v0.1.0")
      assert.deepEqual(checks().map((r) => r.body), ['{"auto":true}', '{"auto":false}'])

      for (const [failure, words] of [["unreachable", "Could not reach GitHub"], ["clockWrong", "Clock is wrong"], ["filesUnavailable", "Release files unavailable"], ["malformed", "Unknown format"]]) {
        daemon.set({ checkFails: failure })
        await checkButton(page).click()
        const why = line(page).getByRole("button", { name: new RegExp(`^Check for updates: ${words}, `) })
        await why.waitFor()
        assert.equal(await toneOf(why), "muted")
        assert.equal(await shownWords(line(page)), "v0.1.0")
      }
      await line(page).getByRole("button", { name: /^Check for updates: / }).click()
      assert.match(await shownWords(card(page)), /^Unknown format (now|\d+\w+ ago|just now)/)
      daemon.set({ checkFails: null, latest: "v0.2.0" })
      await checkButton(page).click()
      await updateButton(page).waitFor()
      assert.equal(await shownWords(line(page)), "v0.1.0 v0.2.0 Update")
      assert.equal(await line(page).getByRole("button").count(), 1, "the offer stands alone")

      daemon.reset()
      await page.reload()
      await checkButton(page).waitFor()
      await page.route("**/api/update/check", (r) => r.abort())
      await checkButton(page).click()
      await toast(page, "timed out").waitFor()
      assert.equal((await toast(page, "timed out").innerText()).replace(/\s+/g, " ").trim(), "Check for updates timed out")
      assert.equal(await checkButton(page).isEnabled(), true)
    } finally {
      await close()
    }
  })

  test("17. a development build's About is its version and Xray's: no Check, no box, no Update, no mark", async () => {
    updater({ found: FOUND })
    daemon.set({ version: "dev-7990743", release: null })
    const { page, close } = await open("settings")
    try {
      await line(page).getByText("dev-7990743", { exact: true }).waitFor()
      assert.equal(await shownWords(line(page).locator("xpath=ancestor::*[@data-slot='card']")), "About sidegate dev-7990743 Xray v26.10.31")
      assert.equal(await line(page).getByRole("button").count(), 0)
      assert.equal(await mark(page).count(), 0)
    } finally {
      await close()
    }
  })
})
