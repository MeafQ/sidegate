// The page end to end against the fake daemon: a source's page, its settings and adding one.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { groupView, homeLibrary, server } from "./fake-daemon.mjs"
import {
  describe, test, addMenu, BASE, card, daemon, deleteRefusedOverAnOldRead, headingOf, holdWrites, linesOf, nav, open, pressOver, readsAnswered,
  refreshButton, requests, rowOf, seedTroubled, shownWords, staleDeleteAsksAgain, toast, until,
} from "./page-harness.mjs"

/** A Refresh group as laid out once its dialog has opened all the way: each choice's words and box, and the group's and its field's
 * widths. */
const refreshLayout = (group) => group.evaluate(async (el) => {
  await Promise.allSettled(el.closest("[role=dialog]").getAnimations({ subtree: true }).map((a) => a.finished))
  const items = [...el.querySelectorAll("[role=radio]")].map((b) => ({ words: b.innerText.trim(), ...b.getBoundingClientRect().toJSON() }))
  return { items, group: el.getBoundingClientRect().width, field: el.closest("[data-slot=field]").getBoundingClientRect().width, span: items.at(-1).right - items[0].left }
})

/** Each choice clear of the next, on one line, and the group as wide as its choices, never stretched to its field. */
function assertRefreshLaidOut({ items, group, field, span }, words, at) {
  assert.deepEqual(items.map((i) => i.words), words, `${at}: the choices`)
  for (const [i, item] of items.slice(0, -1).entries()) {
    const next = items[i + 1]
    assert.ok(item.right <= next.left + 1, `${at}: ${item.words} (right ${item.right}) runs over ${next.words} (left ${next.left})`)
    assert.ok(Math.abs(item.top - next.top) < 1, `${at}: ${next.words} on ${item.words}'s line`)
  }
  assert.ok(Math.abs(group - span) < 1, `${at}: the group is as wide as its choices: ${group} for ${span}`)
  assert.ok(group < field - 1, `${at}: the group (${group}) isn't stretched to its field (${field})`)
}

describe("a source's page", () => {
  const settingsDialog = (page) => page.getByRole("dialog", { name: "Settings" })
  const refreshRadio = (page, label) => settingsDialog(page).getByRole("radiogroup", { name: "Refresh" }).getByRole("radio", { name: label, exact: true })
  const openAurora = async (page) => {
    await page.getByRole("button", { name: "Settings for Aurora" }).click()
    await refreshRadio(page, "12h").waitFor()
  }
  /* A pasted source's Save says it replaces every server once text is typed. */
  const sourceSave = (page) => settingsDialog(page).getByRole("button", { name: "Save", exact: true })
  /** Another writer saves Aurora, unheard: no event, so the page holds the view from before. */
  const changeAuroraUnheard = async (origin) => {
    const { revision } = await (await fetch(daemon.url + "api/state")).json()
    const a = daemon.source("aurora")
    daemon.set({ sources: new Map([...daemon.sources().map((x) => [x.id, x]), ["aurora", { ...a, origin: { ...a.origin, ...origin }, revision: a.revision + 1 }]]), revision: revision + 1 })
  }
  /** The daemon's refusal of a User-Agent at view revision `revision`, as a route answers for it. */
  const badAgent = (revision) => ({
    status: 422, contentType: "application/json", headers: { "Sidegate-Revision": String(revision) },
    body: JSON.stringify({ kind: "validation", reason: "badUserAgent", message: "A User-Agent is one line of at most 200 characters." }),
  })
  /** Types `text` as a custom User-Agent under Advanced, and gives its field. */
  const customAgent = async (page, text) => {
    const dialog = settingsDialog(page)
    await dialog.getByRole("button", { name: "Advanced" }).click()
    await dialog.getByRole("combobox", { name: "User-Agent" }).click()
    await page.getByRole("option", { name: "Custom" }).click()
    const agent = dialog.getByLabel("Custom User-Agent")
    await agent.fill(text)
    return agent
  }
  const MINE = "https://mine.example/sub"
  const THEIRS = "https://theirs.example/sub"
  /** Another writer stores Aurora's URL or origin fields, and the page hears of it and reads the view. */
  const storedElsewhere = async (page, { url, ...origin }) => {
    if (url) daemon.secrets("aurora").url = url
    await changeAuroraUnheard(origin)
    daemon.changeSlot("eu", { name: "EU elsewhere" })
    await readsAnswered(page, "api/state")
  }
  /** Every PUT of Aurora the page sends, whether it reaches the daemon or not: `answer` says what becomes of each, by its body. */
  const sourcePuts = async (page, answer) => {
    const sent = []
    await page.route("**/api/sources/aurora", (r) => {
      if (r.request().method() !== "PUT") return r.continue()
      const headers = r.request().headers()
      const body = JSON.parse(r.request().postData())
      sent.push({ key: headers["idempotency-key"], ifMatch: headers["if-match"], body, rename: renaming(body) })
      const how = answer(body)
      if (how === "lose") return r.fetch().then(() => r.abort())
      if (how instanceof Promise) return how.then(() => r.continue())
      return how === "drop" ? r.abort() : how === "pass" ? r.continue() : r.fulfill(how)
    })
    return sent
  }
  /** A gate a PUT waits at until `open`. */
  const gate = () => {
    let open
    const held = new Promise((done) => { open = done })
    return { held, open }
  }
  const urlReads = () => requests("GET", "api/sources/aurora/url").length
  /** The change feed drops and comes back, on the page's clock, so the page reads every query again. */
  const reconnect = async (page) => {
    const before = requests("GET", "api/events").length
    daemon.dropEvents()
    await page.clock.fastForward(1_100)
    await until(() => requests("GET", "api/events").length > before && daemon.sseClients() > 0, "the feed back")
    await readsAnswered(page, "api/state")
  }
  const showUrl = async (page) => {
    await settingsDialog(page).getByRole("button", { name: "Show URL" }).click()
    await until(async () => (await settingsDialog(page).getByLabel("URL", { exact: true }).inputValue()) !== "", "the eye shows the URL")
  }
  const inlineRetry = (page) => settingsDialog(page).getByRole("button", { name: "Retry" })
  /** The heading's rename to Borealis, which sends no URL, as a Save that changed one does. */
  const renaming = (body) => body.name === "Borealis" && body.origin.url === null
  const renameAurora = async (page) => {
    await page.locator("[data-slot=source-heading]").locator("button[aria-label^='Rename ']").click()
    await page.getByLabel("Name of Aurora").fill("Borealis")
    await page.keyboard.press("Enter")
  }
  /** Past the deadline of a Save whose attempts all go unanswered, on the page's clock. While its settings are open it is their Request
   * timed out and its Retry, and no toast; with them closed, its toast, past one a Retry dismissed on its way out. */
  const noAnswer = async (page) => {
    await page.clock.fastForward(61_000)
    const said = page.locator('[data-sonner-toast][data-removed="false"]').filter({ hasText: "timed out" })
    if ((await settingsDialog(page).count()) > 0) {
      const line = settingsDialog(page).locator(':has(> [id$="-no-answer"])')
      await line.waitFor()
      assert.equal(await said.count(), 0, "no toast while the settings say it")
      return line
    }
    await until(async () => (await said.count()) === 1, "one no-answer toast")
    return said
  }

  test("a subscription can distinguish Reality exits by SNI below User-Agent", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      const dialog = settingsDialog(page)
      const split = dialog.getByRole("switch", { name: "Separate Reality servers by SNI" })
      await openAurora(page)
      await dialog.getByRole("button", { name: "Advanced" }).click()
      const agent = await dialog.getByRole("combobox", { name: "User-Agent" }).boundingBox()
      assert.ok((await split.boundingBox()).y >= agent.y + agent.height)
      assert.equal(await split.isChecked(), false)
      await split.click()
      await sourceSave(page).click()
      await dialog.waitFor({ state: "detached" })
      assert.equal(daemon.source("aurora").origin.splitRealitySni, true)
      await openAurora(page)
      await dialog.getByRole("button", { name: "Advanced" }).click()
      assert.equal(await split.isChecked(), true)
      await split.click()
      await sourceSave(page).click()
      await dialog.waitFor({ state: "detached" })
      assert.equal(daemon.source("aurora").origin.splitRealitySni, false)
    } finally {
      await close()
    }
  })

  test("17. Esc in the heading's name field puts the name back and gives the keys back to its pencil", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await page.locator("[data-slot=source-heading]").locator("button[aria-label^='Rename ']").click()
      await page.getByLabel("Name of Aurora").fill("Borealis")
      await page.keyboard.press("Escape")
      await until(async () => (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Rename Aurora", "the keys on the pencil")
      assert.equal(daemon.source("aurora").name, "Aurora", "nothing sent")
    } finally {
      await close()
    }
  })

  test("17. a source's Save with no answer for 30 s: the dialog editable with Request timed out and its Retry and no toast, the Retry sends the same save under its key, and what was picked since stays", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      let down = true
      await page.route("**/api/sources/aurora", (r) => (r.request().method() === "PUT" && down ? r.abort() : r.continue()))
      await refreshRadio(page, "12h").click()
      await sourceSave(page).click()
      assert.equal(await sourceSave(page).getAttribute("aria-busy"), "true", "Save is Pending")
      await page.keyboard.press("Escape")
      assert.equal(await settingsDialog(page).isVisible(), true, "nothing closes it while its Save is out")
      await page.clock.fastForward(31_000)
      await settingsDialog(page).getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await toast(page, "timed out").count(), 0, "the dialog says it, and no toast does")
      await refreshRadio(page, "3h").click()
      down = false
      await inlineRetry(page).click()
      await until(() => daemon.source("aurora").origin.refreshEverySeconds === 43200, "Retry lands the 12h")
      assert.equal(new Set(requests("PUT", "api/sources/aurora").map((r) => r.idempotencyKey)).size, 1, "under the key every attempt had")
      await until(async () => (await refreshRadio(page, "3h").getAttribute("aria-checked")) === "true" && (await sourceSave(page).isEnabled()), "the 3h picked since stays, to be saved")
    } finally {
      await close()
    }
  })

  test("17. a source's tab left while its Save is out, then refused, shows its typing and the refusal when its settings open again", async () => {
    const { page, close } = await open("servers")
    try {
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      let release
      let refused = false
      const held = new Promise((done) => { release = done })
      await page.route("**/api/sources/aurora", async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        await held
        await r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "badRefresh", message: "Below zero" }) })
        refused = true
      })
      await refreshRadio(page, "12h").click()
      await sourceSave(page).click()
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      release()
      await until(() => refused, "the refusal")
      await toast(page, "invalid refresh interval").waitFor()
      assert.equal((await toast(page, "invalid refresh interval").innerText()).replace(/\s+/g, " ").trim(), "Aurora invalid refresh interval", "its toast said it on All servers")
      await page.waitForTimeout(200)
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      assert.equal(await refreshRadio(page, "12h").getAttribute("aria-checked"), "true", "the typing kept")
      assert.equal(await settingsDialog(page).locator("[data-slot=field-error]").innerText(), "Invalid refresh interval", "and the refusal under it")
      assert.equal(await toast(page, "invalid refresh interval").count(), 1, "said once")
      assert.equal(daemon.source("aurora").origin.refreshEverySeconds, 21600, "nothing stored")
    } finally {
      await close()
    }
  })

  test("17. settings left after their Save's no answer open again on its typing, and its Retry is theirs", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      const keys = new Set()
      await page.route("**/api/sources/aurora", (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        keys.add(r.request().headers()["idempotency-key"])
        return r.abort()
      })
      await refreshRadio(page, "Off").click()
      await sourceSave(page).click()
      const said = await noAnswer(page)
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      assert.equal(await refreshRadio(page, "Off").getAttribute("aria-checked"), "true", "the typing kept")
      await settingsDialog(page).getByText("Request timed out", { exact: true }).waitFor()
      await said.getByRole("button", { name: "Retry" }).click()
      await until(async () => (await sourceSave(page).getAttribute("aria-busy")) === "true", "the Retry is the settings' Save, Pending")
      await page.clock.fastForward(31_000)
      await settingsDialog(page).getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await refreshRadio(page, "Off").getAttribute("aria-checked"), "true")
      assert.equal(keys.size, 1, "every attempt under the first key")
    } finally {
      await close()
    }
  })

  test("17. after no answer, Save of an unedited draft is its Retry though another writer changed its User-Agent too, so their URL stays; the next Save goes over theirs", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      let mode = "drop"
      const sent = await sourcePuts(page, () => mode)
      await settingsDialog(page).getByLabel("URL", { exact: true }).fill(MINE)
      await sourceSave(page).click()
      await noAnswer(page)
      await storedElsewhere(page, { url: THEIRS, userAgent: "Other/1.0" })
      mode = "pass"
      await sourceSave(page).click()
      await toast(page, "changed since this Save").waitFor()
      assert.deepEqual([[...new Set(sent.map((w) => w.key))].length, [...new Set(sent.map((w) => JSON.stringify(w.body)))].length, [...new Set(sent.map((w) => w.ifMatch))]], [1, 1, ['"1"']], "one key, one body, the first revision")
      assert.equal(sent[0].body.origin.userAgent, "Happ/3.0.0", "the body as first sent, with the old User-Agent")
      assert.deepEqual([daemon.secrets("aurora").url, daemon.source("aurora").origin.userAgent], [THEIRS, "Other/1.0"])
      await sourceSave(page).click()
      await until(() => daemon.secrets("aurora").url === MINE, "the next Save goes over what is stored")
      assert.notEqual(sent.at(-1).key, sent[0].key, "a new write")
      assert.equal(sent.at(-1).ifMatch, '"2"')
      assert.equal(daemon.source("aurora").origin.userAgent, "Other/1.0", "their User-Agent, untouched here, stands")
    } finally {
      await close()
    }
  })

  test("17. a heading rename that lands after Settings' Save had no answer leaves that Save's Retry, and its replay meets the rename as a conflict; the next Save keeps the new name", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      let mode = "drop"
      const sent = await sourcePuts(page, (body) => (renaming(body) ? "pass" : mode))
      await settingsDialog(page).getByLabel("URL", { exact: true }).fill(MINE)
      await sourceSave(page).click()
      await noAnswer(page)
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await renameAurora(page)
      await until(() => daemon.source("aurora").name === "Borealis", "the rename lands")
      await readsAnswered(page, "api/state")
      await page.getByRole("button", { name: "Settings for Borealis" }).click()
      await refreshRadio(page, "12h").waitFor()
      mode = "pass"
      await sourceSave(page).click()
      const said = toast(page, "changed since this Save")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "Aurora changed since this Save Save again to apply", "true after the owner's own rename too")
      const saves = sent.filter((w) => !w.rename)
      assert.deepEqual([[...new Set(saves.map((w) => w.key))].length, [...new Set(saves.map((w) => w.ifMatch))]], [1, ['"1"']])
      assert.equal(daemon.secrets("aurora").url, "https://aurora.example/sub", "nothing stored over the rename")
      await sourceSave(page).click()
      await until(() => daemon.secrets("aurora").url === MINE, "the next Save stores the URL")
      const last = sent.filter((w) => !w.rename).at(-1)
      assert.deepEqual([last.key === saves[0].key, last.ifMatch, last.body.name], [false, '"2"', "Borealis"], "a new write at the rename's revision, its name kept")
    } finally {
      await close()
    }
  })

  test("17. a URL put back as the eye showed it, or emptied, keeps the stored one through every Retry, and emptying it masks it", async () => {
    for (const how of ["put back", "emptied"]) {
      const { page, close } = await open("sources/aurora", { clock: true })
      try {
        await openAurora(page)
        const sent = await sourcePuts(page, () => "drop")
        const dialog = settingsDialog(page)
        const url = dialog.getByLabel("URL", { exact: true })
        await dialog.getByRole("button", { name: "Show URL" }).click()
        await until(async () => (await url.inputValue()) === "https://aurora.example/sub", "the eye shows the stored URL")
        await url.fill(MINE)
        await url.fill(how === "put back" ? "https://aurora.example/sub" : "")
        if (how === "emptied") assert.equal(await url.inputValue(), "", "masked again")
        const stepNoAnswer = async () => {
          for (const ms of [1_000, 1_000, 2_000, 4_000, 7_000]) {
            const before = sent.length
            await page.clock.fastForward(ms)
            await until(() => sent.length > before, `${how}: resend after +${ms}ms`)
          }
          await page.clock.fastForward(16_000)
          const line = dialog.locator(':has(> [id$="-no-answer"])')
          await line.waitFor()
          assert.equal(await page.locator('[data-sonner-toast][data-removed="false"]').filter({ hasText: "timed out" }).count(), 0, "no toast while the settings say it")
          return line
        }
        await refreshRadio(page, "Off").click()
        await sourceSave(page).click()
        await until(() => sent.length === 1, `${how}: first attempt`)
        const said = await stepNoAnswer()
        const beforeRetry = sent.length
        await said.getByRole("button", { name: "Retry" }).click()
        await until(() => sent.length > beforeRetry, `${how}: Retry's first attempt`)
        await stepNoAnswer()
        assert.equal(sent.length, 12, `${how}: every attempt and the Retry's`)
        assert.deepEqual([...new Set(sent.map((w) => w.body.origin.url))], [null], `${how}: no PUT sends a URL`)
      } finally {
        await close()
      }
    }
  })

  test("17. a source's landed Save closes its settings and leaves no URL read", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      await showUrl(page)
      await refreshRadio(page, "12h").click()
      await sourceSave(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      const reads = urlReads()
      await reconnect(page)
      assert.equal(urlReads(), reads, "no URL read after the dialog went")
      await openAurora(page)
      assert.equal(await settingsDialog(page).getByLabel("URL", { exact: true }).inputValue(), "", "reopened with dots")
    } finally {
      await close()
    }
  })

  test("17. a Save landed with its answers lost keeps Request timed out and Retry until Retry's own answer closes it", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      let how = "lose"
      await sourcePuts(page, () => how)
      await showUrl(page)
      await refreshRadio(page, "Off").click()
      await sourceSave(page).click()
      await until(() => daemon.source("aurora").origin.paused, "Off lands, its replies lost")
      await noAnswer(page)
      await readsAnswered(page, "api/state")
      await page.clock.fastForward(1_000)
      await settingsDialog(page).getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await sourceSave(page).isDisabled(), true, "the read shows Off, so nothing is left to save")
      how = "pass"
      await inlineRetry(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. settings opened again while their Save is out wait on it and close when it lands", async () => {
    const { page, close } = await open("servers")
    try {
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      const door = gate()
      await sourcePuts(page, () => door.held)
      await refreshRadio(page, "Off").click()
      await sourceSave(page).click()
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      assert.equal(await sourceSave(page).getAttribute("aria-busy"), "true", "sending")
      assert.equal(await settingsDialog(page).getByRole("button", { name: "Show URL" }).isDisabled(), true, "the eye waits")
      await page.keyboard.press("Escape")
      assert.equal(await settingsDialog(page).isVisible(), true, "nothing closes it while its Save is sent")
      door.open()
      await settingsDialog(page).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. a URL a Save replaced is read anew when the eye asks", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      await showUrl(page)
      const url = settingsDialog(page).getByLabel("URL", { exact: true })
      await url.fill(MINE)
      await sourceSave(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      const reads = urlReads()
      await openAurora(page)
      assert.equal(await url.inputValue(), "", "dots")
      await showUrl(page)
      assert.equal(await url.inputValue(), MINE, "the URL stored now")
      assert.equal(urlReads(), reads + 1, "read anew")
    } finally {
      await close()
    }
  })

  test("17. settings opened after a rename's no answer say no Request timed out", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await sourcePuts(page, () => "drop")
      await renameAurora(page)
      await noAnswer(page)
      await readsAnswered(page, "api/state")
      await page.clock.fastForward(1_000)
      await openAurora(page)
      assert.equal(await settingsDialog(page).getByText("Request timed out", { exact: true }).count(), 0, "the rename's toast says it, the settings don't")
      assert.equal(await inlineRetry(page).count(), 0)
    } finally {
      await close()
    }
  })

  test("17. settings reopened after leaving take over the no-answer toast, close when Retry lands, and read no URL after", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      let how = "drop"
      await sourcePuts(page, () => how)
      await refreshRadio(page, "Off").click()
      await sourceSave(page).click()
      await noAnswer(page)
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      const said = toast(page, "timed out")
      await said.waitFor()
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      await settingsDialog(page).getByText("Request timed out", { exact: true }).waitFor()
      await until(async () => (await toast(page, "timed out").count()) === 0, "reopening the form takes back its toast")
      await showUrl(page)
      const door = gate()
      how = door.held
      await inlineRetry(page).click()
      await until(async () => (await sourceSave(page).getAttribute("aria-busy")) === "true", "sending")
      assert.equal(await settingsDialog(page).getByRole("button", { name: /URL/ }).isDisabled(), true, "the eye waits")
      assert.equal(await settingsDialog(page).getByLabel("URL", { exact: true }).inputValue(), "", "masked while it is out")
      const reads = urlReads()
      door.open()
      await settingsDialog(page).waitFor({ state: "detached" })
      await page.waitForTimeout(300)
      assert.equal(urlReads(), reads, "no URL read after")
    } finally {
      await close()
    }
  })

  test("17. settings left after no answer keep a URL typed since through that Save's landing elsewhere", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      let how = "drop"
      const sent = await sourcePuts(page, () => how)
      await refreshRadio(page, "Off").click()
      await sourceSave(page).click()
      await noAnswer(page)
      await settingsDialog(page).getByLabel("URL", { exact: true }).fill(MINE)
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      const said = toast(page, "timed out")
      await said.waitFor()
      how = "pass"
      await said.getByRole("button", { name: "Retry" }).click()
      await until(() => daemon.source("aurora").origin.paused, "the toast's Retry on All servers stores Off")
      await readsAnswered(page, "api/state")
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      const url = settingsDialog(page).getByLabel("URL", { exact: true })
      assert.equal(await url.inputValue(), "", "dots, with the eye")
      await settingsDialog(page).getByRole("button", { name: "Show URL" }).click()
      assert.equal(await url.inputValue(), MINE, "the eye shows what was typed")
      await sourceSave(page).click()
      await until(() => daemon.secrets("aurora").url === MINE, "Save sends it")
      assert.equal(sent.at(-1).body.origin.url, MINE)
    } finally {
      await close()
    }
  })

  test("17. a URL put back stays a keep after no answer, and another writer's URL survives the next Save", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      let how = "lose"
      const sent = await sourcePuts(page, () => how)
      await showUrl(page)
      const url = settingsDialog(page).getByLabel("URL", { exact: true })
      await url.fill(MINE)
      await url.fill("https://aurora.example/sub")
      await refreshRadio(page, "Off").click()
      await sourceSave(page).click()
      await until(() => daemon.source("aurora").origin.paused, "Off lands, its replies lost")
      await noAnswer(page)
      await storedElsewhere(page, { url: THEIRS })
      await page.clock.fastForward(1_000)
      assert.equal(await sourceSave(page).isDisabled(), true, "nothing left to save")
      how = "pass"
      await inlineRetry(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      await openAurora(page)
      await refreshRadio(page, "12h").click()
      await sourceSave(page).click()
      await until(() => daemon.source("aurora").origin.refreshEverySeconds === 43200, "the next Save lands")
      assert.equal(sent.at(-1).body.origin.url, null)
      assert.equal(daemon.secrets("aurora").url, THEIRS, "their URL survives")
    } finally {
      await close()
    }
  })

  test("17. a Save seen stored before its no answer keeps a Retry the keyboard reaches inside Settings", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      let how = "lose"
      const sent = await sourcePuts(page, () => how)
      await refreshRadio(page, "Off").click()
      await sourceSave(page).click()
      await until(() => daemon.source("aurora").origin.paused, "Off lands, its replies lost")
      await readsAnswered(page, "api/state")
      await page.route("**/api/state", (r) => r.abort())
      await noAnswer(page)
      assert.equal(await sourceSave(page).isDisabled(), true, "Save has nothing to save")
      how = "pass"
      for (let i = 0; i < 20 && !(await inlineRetry(page).evaluate((b) => b === document.activeElement)); i++) await page.keyboard.press("Tab")
      assert.equal(await inlineRetry(page).evaluate((b) => b === document.activeElement), true, "Tab reaches Retry inside the dialog")
      const before = sent.length
      await page.keyboard.press("Enter")
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.deepEqual([new Set(sent.map((w) => w.key)).size, sent.length > before], [1, true], "Enter sent it again, under the first key")
      await page.clock.fastForward(1_000)
      await until(async () => (await toast(page, "").count()) === 0, "no toast left: the Retry took the no-answer toast, and its landing says nothing")
    } finally {
      await close()
    }
  })

  test("17. a Save answered while state reads fail leaves its settings closable, masked and reading no URL, on the first press or on a Retry", async () => {
    for (const retried of [false, true]) {
      daemon.reset()
      const { page, close } = await open("sources/aurora", { clock: true })
      try {
        await openAurora(page)
        let how = retried ? "drop" : "pass"
        await sourcePuts(page, () => how)
        await showUrl(page)
        await refreshRadio(page, "Off").click()
        await page.route("**/api/state", (r) => r.abort())
        await sourceSave(page).click()
        if (retried) {
          await noAnswer(page)
          how = "pass"
          await inlineRetry(page).click()
        }
        await until(() => daemon.source("aurora").origin.paused, "the 200")
        await until(async () => (await sourceSave(page).getAttribute("aria-busy")) === "true" && (await page.getByRole("button", { name: "Cancel" }).isEnabled()), "waiting for the view, closable")
        const url = settingsDialog(page).getByLabel("URL", { exact: true })
        assert.equal(await url.inputValue(), "", `${retried ? "a Retry" : "a first press"}: masked`)
        assert.equal(await settingsDialog(page).getByRole("button", { name: /URL/ }).isDisabled(), true, "the eye waits")
        const reads = urlReads()
        await page.clock.fastForward(180_000)
        assert.equal(urlReads(), reads, "no URL read while the view is behind")
        await page.keyboard.press("Escape")
        await settingsDialog(page).waitFor({ state: "detached" })
      } finally {
        await close()
      }
    }
  })

  test("17. a source's Settings and Add source close at once while untouched, and ask Discard changes? before an edit goes, by Cancel or Escape", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      const ask = page.getByRole("alertdialog", { name: "Discard changes?" })
      await openAurora(page)
      await page.keyboard.press("Escape")
      await settingsDialog(page).waitFor({ state: "detached" })
      await openAurora(page)
      await settingsDialog(page).getByRole("button", { name: "Cancel", exact: true }).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(await ask.count(), 0, "untouched Settings ask nothing")
      await openAurora(page)
      await refreshRadio(page, "3h").click()
      await settingsDialog(page).getByRole("button", { name: "Cancel", exact: true }).click()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.equal(await refreshRadio(page, "3h").getAttribute("aria-checked"), "true", "Keep editing keeps the edit")
      await page.keyboard.press("Escape")
      await ask.getByRole("button", { name: "Discard", exact: true }).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      await openAurora(page)
      assert.equal(await refreshRadio(page, "3h").getAttribute("aria-checked"), "false", "Discard dropped the edit")
      await page.keyboard.press("Escape")
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(requests("PUT", "api/sources/aurora").length, 0, "nothing saved")

      const add = page.getByRole("dialog", { name: "Add source" })
      const field = add.getByLabel("URL or servers", { exact: true })
      await addMenu(page, "Source")
      await add.getByRole("button", { name: "Cancel", exact: true }).click()
      await add.waitFor({ state: "detached" })
      assert.equal(await ask.count(), 0, "an untouched Add source asks nothing")
      await addMenu(page, "Source")
      await field.fill("https://sub.example.com/api/sub/abc")
      await page.keyboard.press("Escape")
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.equal(await field.inputValue(), "https://sub.example.com/api/sub/abc", "Keep editing keeps what was typed")
      await add.getByRole("button", { name: "Cancel", exact: true }).click()
      await ask.getByRole("button", { name: "Discard", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await addMenu(page, "Source")
      assert.equal(await field.inputValue(), "", "Discard dropped it")
      assert.deepEqual(daemon.sources().map((x) => x.id), ["aurora"], "nothing added")
    } finally {
      await close()
    }
  })

  test("17. settings typed again after a discarded Save say no Request timed out, and their Save is new", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      const sent = await sourcePuts(page, () => "drop")
      await page.route("**/api/state", (r) => r.abort())
      const url = settingsDialog(page).getByLabel("URL", { exact: true })
      await url.fill(MINE)
      await sourceSave(page).click()
      await noAnswer(page)
      await settingsDialog(page).getByRole("button", { name: "Cancel" }).click()
      await page.getByRole("alertdialog", { name: "Discard changes?" }).getByRole("button", { name: "Discard", exact: true }).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      await openAurora(page)
      assert.equal(await settingsDialog(page).getByText("Request timed out", { exact: true }).count(), 0, "Cancel dropped the Save's Retry")
      await url.fill(MINE)
      assert.equal(await settingsDialog(page).getByText("Request timed out", { exact: true }).count(), 0)
      const before = sent.length
      await sourceSave(page).click()
      await until(() => sent.length > before, "the new Save")
      assert.notEqual(sent.at(-1).key, sent[0].key, "a new write")
    } finally {
      await close()
    }
  })

  test("17. another writer storing what an unanswered Save sent leaves its Retry, whose own 412 closes the settings", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      let how = "drop"
      const sent = await sourcePuts(page, () => how)
      await refreshRadio(page, "Off").click()
      await sourceSave(page).click()
      await noAnswer(page)
      await storedElsewhere(page, { paused: true })
      await page.clock.fastForward(1_000)
      await settingsDialog(page).getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await inlineRetry(page).isVisible(), true, "a read that shows what it sent closes nothing")
      how = "pass"
      await inlineRetry(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(sent.at(-1).ifMatch, '"1"', "the Retry at the first revision")
      assert.ok(requests("PUT", "api/sources/aurora").some((r) => r.status === 412), "its 412 agrees")
      assert.equal(await toast(page, "changed").count(), 0, "no toast")
    } finally {
      await close()
    }
  })

  test("17. a Save refused in front after an attempt may have landed keeps its typing, and Save with no edit is its Retry", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      let how = "drop"
      const sent = await sourcePuts(page, () => how)
      const url = settingsDialog(page).getByLabel("URL", { exact: true })
      await url.fill(MINE)
      await sourceSave(page).click()
      await until(() => sent.length === 1, "the first attempt, dropped")
      how = { status: 413, contentType: "text/html", body: "<h1>413</h1>" }
      await page.clock.fastForward(1_100)
      await settingsDialog(page).getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await url.inputValue(), MINE, "the typing kept")
      how = "pass"
      await sourceSave(page).click()
      await until(() => daemon.secrets("aurora").url === MINE, "the Retry lands")
      assert.equal(new Set(sent.map((w) => w.key)).size, 1, "Save sent the first key")
    } finally {
      await close()
    }
  })

  test("17. settings opened during a Retry from elsewhere hold only until it is answered, their URL masked", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      let how = "drop"
      await sourcePuts(page, () => how)
      await settingsDialog(page).getByLabel("URL", { exact: true }).fill(MINE)
      await sourceSave(page).click()
      await page.clock.fastForward(5_000)
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      const said = await noAnswer(page)
      const door = gate()
      how = door.held
      await said.getByRole("button", { name: "Retry" }).click()
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      const url = settingsDialog(page).getByLabel("URL", { exact: true })
      assert.equal(await sourceSave(page).getAttribute("aria-busy"), "true", "sending")
      assert.equal(await url.inputValue(), "", "the URL typed before is dots")
      await page.keyboard.press("Escape")
      assert.equal(await settingsDialog(page).isVisible(), true, "held while sent")
      await page.route("**/api/state", (r) => r.abort())
      door.open()
      await until(() => daemon.secrets("aurora").url === MINE, "the 200")
      await until(async () => (await page.getByRole("button", { name: "Cancel" }).isEnabled()), "answered, it closes as ever")
      assert.equal(await url.inputValue(), "", "still masked")
      await page.keyboard.press("Escape")
      await settingsDialog(page).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. after no answer an invalid URL typed since leaves Retry reachable, and the old Save's landing keeps it", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      let how = "drop"
      await sourcePuts(page, () => how)
      await refreshRadio(page, "Off").click()
      await sourceSave(page).click()
      await noAnswer(page)
      const url = settingsDialog(page).getByLabel("URL", { exact: true })
      await url.fill("http://not-https")
      await pressOver(sourceSave(page), url)
      how = "pass"
      await inlineRetry(page).click()
      await until(() => daemon.source("aurora").origin.paused, "the Retry lands Off")
      await readsAnswered(page, "api/state")
      assert.equal(await settingsDialog(page).isVisible(), true, "the URL typed since is left to save")
      assert.equal(await url.inputValue(), "http://not-https")
      assert.equal(await refreshRadio(page, "Off").getAttribute("aria-checked"), "true")
    } finally {
      await close()
    }
  })

  test("17. a source deleted after its settings' Save had no answer leaves nothing to a source made again at its id", async () => {
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("servers", { clock: true })
    try {
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      await sourcePuts(page, () => "drop")
      await settingsDialog(page).getByLabel("URL", { exact: true }).fill(MINE)
      await sourceSave(page).click()
      await noAnswer(page)
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await page.unroute("**/api/sources/aurora")
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const confirm = page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true })
      await until(() => confirm.isEnabled(), "Delete enables")
      await confirm.click()
      await page.waitForURL(/\/servers$/)
      assert.equal(daemon.source("aurora"), undefined)
      const made = await fetch(daemon.url + "api/sources/aurora", {
        method: "PUT", headers: { "Content-Type": "application/json", "If-None-Match": "*", "Idempotency-Key": "another-client", "X-Sidegate-Csrf": "token-1" },
        body: JSON.stringify({ name: "Aurora", origin: { kind: "remote", url: THEIRS, userAgent: "Happ/3.0.0", refreshEverySeconds: 21600, paused: false } }),
      })
      assert.equal(made.status, 200, "another client makes a source at the same id")
      await nav(page).locator(`a[href$="/sources/aurora"]`).waitFor()
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      await openAurora(page)
      const dialog = settingsDialog(page)
      assert.equal(await dialog.getByText("Request timed out", { exact: true }).count(), 0, "no old Retry")
      assert.equal(await sourceSave(page).isDisabled(), true, "its own clean fields")
      await showUrl(page)
      assert.equal(await dialog.getByLabel("URL", { exact: true }).inputValue(), THEIRS, "its own URL")
    } finally {
      await close()
    }
  })

  /** Another client: Aurora's DELETE, and Aurora made again at its id with their URL. */
  const elsewhere = {
    remove: () => fetch(daemon.url + "api/sources/aurora", { method: "DELETE", headers: { "If-Match": '"1"', "Idempotency-Key": "another-client-delete", "X-Sidegate-Csrf": "token-1" } }),
    make: (name = "Aurora") => fetch(daemon.url + "api/sources/aurora", {
      method: "PUT", headers: { "Content-Type": "application/json", "If-None-Match": "*", "Idempotency-Key": "another-client-make", "X-Sidegate-Csrf": "token-1" },
      body: JSON.stringify({ name, origin: { kind: "remote", url: THEIRS, userAgent: "Happ/3.0.0", refreshEverySeconds: 21600, paused: false } }),
    }),
  }
  /** Aurora's Settings at its Save of my URL, every PUT dropped until `how` says else, left for All servers after its no answer. */
  const savedUnheardThenLeft = async (page) => {
    const how = { now: "drop" }
    const sent = await sourcePuts(page, () => how.now)
    await nav(page).locator(`a[href$="/sources/aurora"]`).click()
    await openAurora(page)
    await settingsDialog(page).getByLabel("URL", { exact: true }).fill(MINE)
    await sourceSave(page).click()
    await noAnswer(page)
    await page.goBack()
    await page.waitForURL(/\/servers$/)
    return { how, sent }
  }
  /** The source made again opens clean, and its Refresh alone saved keeps its own URL. */
  const madeAgainKeepsItsUrl = async (page, sent) => {
    await nav(page).locator(`a[href$="/sources/aurora"]`).waitFor()
    await nav(page).locator(`a[href$="/sources/aurora"]`).click()
    await openAurora(page)
    const dialog = settingsDialog(page)
    assert.deepEqual([await dialog.getByText("Request timed out", { exact: true }).count(), await inlineRetry(page).count(), await sourceSave(page).isDisabled()], [0, 0, true], "no old Retry, and its own clean fields")
    await refreshOnlyKeepsItsUrl(page, sent)
  }
  /** In the open settings of the source made again, its Refresh alone saved keeps its own URL. */
  const refreshOnlyKeepsItsUrl = async (page, sent) => {
    await refreshRadio(page, "12h").click()
    await sourceSave(page).click()
    await until(() => daemon.source("aurora").origin.refreshEverySeconds === 43200, "its 12h lands")
    assert.deepEqual([sent.at(-1).body.origin.url, sent.at(-1).ifMatch], [null, '"2"'], "the Save keeps the stored URL, at the one made again's revision")
    assert.equal(daemon.secrets("aurora").url, THEIRS, "the one made again keeps its own URL")
  }
  /** Aurora's Settings at its Save of my URL, which `answer` keeps out while another client deletes Aurora and makes Aurora II at
   * its id with their URL. The page reads Aurora II with that Save still out, as the dialog's name says, and every read of the
   * view after it is held until `free`. */
  const madeAgainUnderTheSave = async (page, answer) => {
    await watchToasts(page)
    const sent = await sourcePuts(page, answer)
    await nav(page).locator(`a[href$="/sources/aurora"]`).click()
    await openAurora(page)
    await settingsDialog(page).getByLabel("URL", { exact: true }).fill(MINE)
    const deleted = daemon.holdReads("api/state")
    await sourceSave(page).click()
    await until(() => sent.length > 0, "the Save is out")
    assert.equal((await elsewhere.remove()).status, 200, "another client deletes Aurora")
    assert.equal((await elsewhere.make("Aurora II")).status, 200, "and makes Aurora II at its id with their URL")
    assert.deepEqual([daemon.source("aurora").revision, daemon.secrets("aurora").url], [2, THEIRS])
    deleted()
    await settingsDialog(page).getByText("Aurora II", { exact: true }).waitFor()
    const free = daemon.holdReads("api/state")
    assert.equal(await sourceSave(page).getAttribute("aria-busy"), "true", "the Save before is still out")
    return { sent, free }
  }
  /** The settings over Aurora II once the Save before has ended: nothing of that Save, typed or kept, and no toast of it. */
  const nothingOfTheSaveBefore = async (page) => {
    const dialog = settingsDialog(page)
    await until(async () => (await sourceSave(page).getAttribute("aria-busy")) !== "true", "the Save before ends")
    assert.deepEqual([
      await dialog.getByLabel("URL", { exact: true }).inputValue(), await dialog.getByText("Request timed out", { exact: true }).count(), await inlineRetry(page).count(), await sourceSave(page).isDisabled(),
    ], ["", 0, 0, true], "my URL, its Request timed out and Retry go, and Save waits for an edit")
    await page.waitForTimeout(500)
    assert.deepEqual((await toastsMounted(page)).filter((words) => /timed out|changed in another tab/.test(words)), [], "no toast of the Save before, for a frame or longer")
  }
  /** From now on, the words of every toast the page mounts, however briefly. */
  const watchToasts = (page) => page.evaluate(() => {
    window.toastsMounted = []
    new MutationObserver((changes) => {
      for (const node of changes.flatMap((change) => [...change.addedNodes])) {
        if (!(node instanceof Element)) continue
        for (const body of [node, ...node.querySelectorAll("[data-reports]")]) if (body.matches("[data-reports]")) window.toastsMounted.push(body.textContent)
      }
    }).observe(document.body, { childList: true, subtree: true })
  })
  const toastsMounted = (page) => page.evaluate(() => window.toastsMounted)

  test("17. a source another client deleted after its settings' Save had no answer: the read that lists it no more takes that Save's Retry, and one made again at its id keeps its URL through a Refresh-only Save", async () => {
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("servers", { clock: true })
    try {
      const { how, sent } = await savedUnheardThenLeft(page)
      assert.equal((await elsewhere.remove()).status, 200, "another client deletes Aurora")
      await nav(page).locator(`a[href$="/sources/aurora"]`).waitFor({ state: "detached" })
      const said = page.locator('[data-sonner-toast][data-removed="false"]').filter({ hasText: "timed out" })
      await until(async () => (await said.count()) === 0, "the deleted source's Retry goes with it")
      assert.equal((await elsewhere.make()).status, 200, "and makes a source at the same id")
      how.now = "pass"
      await madeAgainKeepsItsUrl(page, sent)
    } finally {
      await close()
    }
  })

  test("17. a Save with no answer after the page read Aurora II made at its id leaves nothing of it before the next read, and a Refresh-only Save keeps Aurora II's URL", async () => {
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("servers", { clock: true })
    try {
      const how = { now: "drop" }
      const { sent, free } = await madeAgainUnderTheSave(page, () => how.now)
      await page.clock.fastForward(31_000)
      await nothingOfTheSaveBefore(page)
      how.now = "pass"
      await refreshOnlyKeepsItsUrl(page, sent)
      assert.notEqual(sent.at(-1).key, sent[0].key, "under a key of its own")
      free()
    } finally {
      await close()
    }
  })

  test("17. a Save refused on All servers after the page read Aurora II made at its id: its refusal is one toast for a toast's whole time, and Aurora II's settings open clean", async () => {
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("servers", { clock: true })
    try {
      await watchToasts(page)
      const held = gate()
      let revision = 0
      await page.route("**/api/sources/aurora", async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        await held.held
        await r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": String(revision) }, body: JSON.stringify({ kind: "validation", reason: "badRefresh", message: "Below zero" }) })
      })
      const link = nav(page).locator(`a[href$="/sources/aurora"]`)
      await link.click()
      await openAurora(page)
      await refreshRadio(page, "12h").click()
      await sourceSave(page).click()
      await page.goBack()
      await page.waitForURL(/\/servers$/)
      assert.equal((await elsewhere.remove()).status, 200, "another client deletes Aurora")
      assert.equal((await elsewhere.make("Aurora II")).status, 200, "and makes Aurora II at its id")
      await until(async () => (await link.innerText()).includes("Aurora II"), "the page reads Aurora II")
      revision = (await (await fetch(daemon.url + "api/state")).json()).revision
      held.open()
      const said = toast(page, "invalid refresh interval").and(page.locator('[data-removed="false"]'))
      await said.waitFor()
      await page.clock.fastForward(3_500)
      assert.deepEqual([await said.count(), await said.isVisible()], [1, true], "still there 3.5 s on")
      await page.clock.fastForward(1_500)
      await until(async () => (await said.count()) === 0, "and gone by itself after its time")
      assert.equal((await toastsMounted(page)).filter((words) => words.includes("invalid refresh interval")).length, 1, "said once")
      await link.click()
      await openAurora(page)
      assert.deepEqual([
        await refreshRadio(page, "6h").getAttribute("aria-checked"), await settingsDialog(page).locator("[data-slot=field-error]").count(), await sourceSave(page).isDisabled(),
      ], ["true", 0, true], "Aurora II's own Refresh, no refusal, and Save waits for an edit")
    } finally {
      await close()
    }
  })

  test("17. a source's Save refused at a revision the view hasn't reached shows its refusal under its field at once, and the form takes typing again once the view reaches it", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      const { revision } = await (await fetch(daemon.url + "api/state")).json()
      let at = revision
      await page.route("**/api/sources/aurora", (r) => (r.request().method() !== "PUT" ? r.continue()
        : r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": String(at) }, body: JSON.stringify({ kind: "validation", reason: "badRefresh", message: "Below zero" }) })))
      const error = settingsDialog(page).locator("[data-slot=field-error]")
      const free = daemon.holdReads("api/state")
      await refreshRadio(page, "12h").click()
      await sourceSave(page).click()
      await error.waitFor()
      assert.equal(await error.innerText(), "Invalid refresh interval")
      await until(async () => (await refreshRadio(page, "24h").isEnabled()) && (await sourceSave(page).getAttribute("aria-busy")) === null, "refused at the view's revision, the form takes edits with every read held")
      assert.equal(await sourceSave(page).isDisabled(), true, "and Save waits for an edit of the refused field")
      free()
      at = revision + 1
      await refreshRadio(page, "24h").click()
      assert.equal(await error.count(), 0, "an edit clears it")
      const asked = requests("GET", "api/state").length
      await sourceSave(page).click()
      await error.waitFor()
      assert.equal(await sourceSave(page).getAttribute("aria-busy"), "true", "past the view, Save is Pending while the view is read")
      await until(() => requests("GET", "api/state").length > asked, "the view read again past the refusal")
      assert.equal(await sourceSave(page).getAttribute("aria-busy"), "true", "a view older than the refusal frees nothing")
      daemon.changeSlot("eu", { name: "EU later" }, { announce: false })
      await until(async () => (await refreshRadio(page, "24h").isEnabled()) && (await sourceSave(page).getAttribute("aria-busy")) === null, "the view at the refusal frees the form")
      assert.equal(await error.innerText(), "Invalid refresh interval", "the refusal stays under the field")
      assert.equal(await toast(page, "").count(), 0, "and is no toast")
    } finally {
      await close()
    }
  })

  test("17. a source's rename, its Save and its Delete are one write: while one is out the others take no press, and only the one pressed is Pending", async () => {
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("sources/aurora")
    try {
      const heading = page.locator("[data-slot=source-heading]")
      const name = heading.locator("button[aria-label^='Rename ']")
      const remove = heading.locator("button[aria-label^='Delete ']")
      const door = holdWrites(page, "**/api/sources/aurora")
      await door.install()
      await name.click()
      await page.getByLabel("Name of Aurora").fill("Borealis")
      await page.keyboard.press("Enter")
      await until(async () => (await name.getAttribute("aria-busy")) === "true", "the rename is Pending")
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Rename Borealis", "Enter gives the keys back to the pencil, which keeps them while the rename is out")
      assert.equal(await remove.isDisabled(), true, "Delete waits while the rename is out")
      await page.getByRole("button", { name: "Settings for Aurora" }).click()
      await refreshRadio(page, "12h").waitFor()
      assert.equal(await sourceSave(page).getAttribute("aria-busy"), null, "the dialog's Save isn't Pending for the rename")
      assert.equal(await sourceSave(page).isDisabled(), true, "and takes no press")
      await page.keyboard.press("Escape")
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.match(await name.getAttribute("aria-label"), /Borealis/, "the dialog closes, and the rename's name stays")
      await door.release()
      await until(() => daemon.source("aurora").name === "Borealis", "the rename lands")
      await until(async () => (await name.getAttribute("aria-busy")) === null && (await remove.isEnabled()), "the rename landed, both take a press")

      await page.getByRole("button", { name: "Settings for Borealis" }).click()
      await refreshRadio(page, "12h").click()
      await sourceSave(page).click()
      await until(async () => (await sourceSave(page).getAttribute("aria-busy")) === "true", "Save is Pending")
      assert.equal(await name.getAttribute("aria-busy"), null, "the name isn't Pending for the dialog's Save")
      assert.equal(await name.isDisabled(), true, "and takes no press")
      assert.equal(await remove.isDisabled(), true, "nor does Delete")
      await door.release()
      await settingsDialog(page).waitFor({ state: "detached" })

      await until(() => remove.isEnabled(), "Save landed, Delete takes a press")
      await remove.click()
      const dialog = page.getByRole("alertdialog")
      const confirm = dialog.getByRole("button", { name: "Delete", exact: true })
      await until(() => confirm.isEnabled(), "Delete enables")
      await confirm.click()
      await until(async () => (await confirm.getAttribute("aria-busy")) === "true", "Delete is Pending")
      assert.equal(await name.getAttribute("aria-busy"), null, "the name isn't Pending for the Delete")
      assert.equal(await name.isDisabled(), true, "and takes no press")
      assert.equal(await settingsDialog(page).count(), 0, "the settings saved before stay closed")
      await door.release()
      await page.waitForURL(/\/servers$/)
      assert.equal(daemon.source("aurora"), undefined)
    } finally {
      await close()
    }
  })

  test("17. a source's Delete opened while its rename has no answer is not that rename's: Delete takes no press and isn't Pending, and Cancel closes it", async () => {
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      const heading = page.locator("[data-slot=source-heading]")
      await page.route("**/api/sources/aurora", (r) => (r.request().method() === "PUT" ? r.abort() : r.continue()))
      await heading.locator("button[aria-label^='Rename ']").click()
      await page.getByLabel("Name of Aurora").fill("Borealis")
      await page.keyboard.press("Enter")
      await page.route("**/api/state", (r) => r.abort())
      await page.clock.fastForward(31_000)
      await toast(page, "timed out").waitFor()
      const remove = heading.locator("button[aria-label^='Delete ']")
      await until(() => remove.isEnabled(), "Delete takes a press once the rename has ended unanswered")
      await remove.click()
      const dialog = page.getByRole("alertdialog")
      const confirm = dialog.getByRole("button", { name: "Delete", exact: true })
      await confirm.waitFor()
      assert.equal(await confirm.getAttribute("aria-busy"), null, "the rename's write is not the Delete's Pending")
      assert.equal(await confirm.isDisabled(), true, "and Delete waits for it")
      await dialog.getByRole("button", { name: "Cancel" }).click()
      await dialog.waitFor({ state: "detached" })
      assert.ok(daemon.source("aurora"), "nothing deleted")
    } finally {
      await close()
    }
  })

  test("17. a source's settings opened and closed while its rename has no answer leave that rename's toast and its Retry", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      const heading = page.locator("[data-slot=source-heading]")
      let down = true
      await page.route("**/api/sources/aurora", (r) => (r.request().method() === "PUT" && down ? r.abort() : r.continue()))
      await heading.locator("button[aria-label^='Rename ']").click()
      await page.getByLabel("Name of Aurora").fill("Borealis")
      await page.keyboard.press("Enter")
      await page.route("**/api/state", (r) => (down ? r.abort() : r.continue()))
      await page.clock.fastForward(31_000)
      const unanswered = toast(page, "timed out")
      await unanswered.waitFor()
      await page.getByRole("button", { name: /^Settings for / }).click()
      await refreshRadio(page, "12h").waitFor()
      await page.keyboard.press("Escape")
      await settingsDialog(page).waitFor({ state: "detached" })
      await page.clock.fastForward(1000)
      assert.equal(await unanswered.count(), 1, "the rename's toast stays")
      down = false
      await unanswered.getByRole("button", { name: "Retry" }).click()
      await until(() => daemon.source("aurora").name === "Borealis", "Retry sends the rename")
    } finally {
      await close()
    }
  })

  test("17. a source's rename that meets another writer's is a single control's conflict: the name goes back to what is stored, the toast says theirs and mine with Keep mine, and Keep mine renames over the source as stored", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      const name = page.locator("[data-slot=source-heading]").locator("button[aria-label^='Rename ']")
      await name.click()
      await page.getByLabel("Name of Aurora").fill("Mine")
      let theirs = false
      await page.route("**/api/sources/aurora", async (r) => {
        if (r.request().method() === "PUT" && !theirs) {
          theirs = true
          daemon.renameSource("aurora", "Theirs")
        }
        await r.continue()
      })
      await page.keyboard.press("Enter")
      const said = toast(page, "changed to")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "Aurora changed to Theirs Your value: Mine Keep mine")
      await until(async () => (await name.getAttribute("aria-label")) === "Rename Theirs", "the name goes back to what is stored")
      assert.equal(await page.getByRole("button", { name: /^(Save|Discard)$/ }).count(), 0, "no Save and no Discard")
      const origin = daemon.source("aurora").origin
      await said.getByRole("button", { name: "Keep mine" }).click()
      await until(() => daemon.source("aurora").name === "Mine", "Keep mine renames over what is stored")
      await until(async () => (await name.getAttribute("aria-label")) === "Rename Mine", "the heading shows it")
      assert.deepEqual(daemon.source("aurora").origin, origin, "and nothing else of the source moves")
      await until(async () => (await toast(page, "").count()) === 0, "Keep mine takes its toast")
    } finally {
      await close()
    }
  })

  test("17. a pasted source's Servers text the daemon refuses is the stock invalid field with its reason tied to it, once, and Save disabled until the next edit", async () => {
    seedTroubled()
    const { page, close } = await open("sources/pasted", { width: 1280 })
    try {
      await page.getByRole("button", { name: "Settings for Pasted" }).click()
      const servers = settingsDialog(page).getByRole("textbox", { name: "Servers" })
      await servers.fill("not a valid server")
      await sourceSave(page).click()
      await until(async () => (await servers.getAttribute("aria-invalid")) === "true", "the Servers field ringed")
      const [reason, about] = (await servers.getAttribute("aria-describedby") ?? "").split(" ")
      assert.ok(reason, "its reason is tied to it")
      assert.equal(await page.locator(`[id="${reason}"]`).innerText(), "Unknown format")
      assert.equal(await page.locator(`[id="${about}"]`).innerText(), "Links or JSON for all servers in this source.", "beside what the field holds")
      assert.equal(await settingsDialog(page).getByText("Unknown format", { exact: true }).count(), 1, "once")
      assert.equal(await sourceSave(page).isDisabled(), true, "Save disabled while the refused text stands")
      assert.equal(await toast(page, "").count(), 0, "and no toast")
      await servers.fill("trojan://pw@b.example:443#Borealis")
      assert.equal(await servers.getAttribute("aria-invalid"), null, "an edit clears it")
      assert.equal(await sourceSave(page).isEnabled(), true)
    } finally {
      await close()
    }
  })

  test("17. what a pasted source's Servers hold is said beside Cancel and Save, wrapping before they drop", async () => {
    seedTroubled()
    const { page, close } = await open("sources/pasted", { width: 390 })
    try {
      await page.getByRole("button", { name: "Settings for Pasted" }).click()
      const dialog = settingsDialog(page)
      await dialog.getByRole("textbox", { name: "Servers" }).waitFor()
      const parts = { note: dialog.getByText("Links or JSON for all servers in this source."), Cancel: dialog.getByRole("button", { name: "Cancel", exact: true }), Save: sourceSave(page) }
      assert.deepEqual(await linesOf(parts), ["note · Cancel · Save"])
    } finally {
      await close()
    }
  })

  test("17. a pasted source's Settings read its servers' text as they open and show it whole, save nothing for it as read, and replace every server with an edit of it", async () => {
    const A = "trojan://pw-a@a.example.net:443?sni=a.example.net#Alpha"
    const B = "trojan://pw-b@b.example.net:443?sni=b.example.net#Bravo"
    const [alpha] = daemon.pasteSource("mine", "Mine", `${A}\n${B}`)
    const { page, close } = await open("sources/mine", { width: 1280 })
    try {
      let answer
      await page.route("**/api/sources/mine/text", async (route) => { await new Promise((r) => { answer = r }); await route.continue() })
      await page.getByRole("button", { name: "Settings for Mine" }).click()
      await settingsDialog(page).getByRole("status", { name: "Loading servers…" }).waitFor()
      assert.equal(await sourceSave(page).isDisabled(), true, "nothing to save while it reads")
      await until(() => answer, "the text read as Settings open")
      answer()
      const servers = settingsDialog(page).getByRole("textbox", { name: "Servers" })
      await until(async () => (await servers.inputValue().catch(() => "")) === `${A}\n${B}`, "the servers' text, whole, with no Show to press")
      assert.equal(await settingsDialog(page).getByRole("button", { name: /servers$/ }).count(), 0, "no eye")
      assert.equal(await servers.getAttribute("placeholder"), "Paste links or JSON")
      assert.equal(await settingsDialog(page).getByText("Links or JSON for all servers in this source.").count(), 1, "what the field holds, under it")
      assert.equal(await sourceSave(page).isDisabled(), true, "the text as read saves nothing")
      await servers.fill("")
      await pressOver(sourceSave(page), servers)
      assert.equal(await settingsDialog(page).getByRole("alert").innerText(), "Required", "nor does no text")
      const C = "trojan://pw-c@c.example.net:443?sni=c.example.net#Charlie"
      await servers.fill(`${A}\n${C}`)
      assert.equal(await sourceSave(page).isEnabled(), true, "an edit saves")
      await sourceSave(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      const put = requests("PUT", "api/sources/mine").at(-1)
      assert.deepEqual(JSON.parse(put.body).origin, { kind: "manual", text: `${A}\n${C}` }, "the whole text replaces the source's")
      await rowOf(page, "Charlie").waitFor()
      assert.equal(daemon.catalogue().find((l) => l.label === "Alpha")?.id, alpha, "a server it lists again keeps its id")
      assert.equal(daemon.catalogue().find((l) => l.label === "Bravo")?.presence, "missing", "one it drops goes missing, as Go's paste leaves it")
      assert.equal(await rowOf(page, "Bravo").count(), 0, "and nothing names it, so the table shows it no more")
    } finally {
      await close()
    }
  })

  test("17. a pasted source whose servers can't be shown as one text says to edit them one at a time, and its Settings save nothing", async () => {
    daemon.pasteSource("mine", "Mine", "trojan://pw-a@a.example.net:443?sni=a.example.net#Alpha")
    daemon.set({ refuses: { "GET api/sources/mine/text": "mixedFormats" } })
    const { page, close } = await open("sources/mine", { width: 1280 })
    try {
      await page.getByRole("button", { name: "Settings for Mine" }).click()
      await settingsDialog(page).getByRole("alert").getByText("Edit servers one at a time", { exact: true }).waitFor()
      assert.equal(await settingsDialog(page).getByRole("textbox").count(), 0, "no field to lose text in")
      assert.equal(await sourceSave(page).isDisabled(), true)
    } finally {
      await close()
    }
  })

  test("17. a pasted source's Settings save text edited over the servers they showed at that revision: another writer's server added since is a conflict, never dropped unseen", async () => {
    const A = "trojan://pw-a@a.example.net:443?sni=a.example.net#Alpha"
    const B = "trojan://pw-b@b.example.net:443?sni=b.example.net#Bravo"
    daemon.pasteSource("mine", "Mine", `${A}\n${B}`)
    const { page, close } = await open("sources/mine", { width: 1280 })
    try {
      await page.getByRole("button", { name: "Settings for Mine" }).click()
      const servers = settingsDialog(page).getByRole("textbox", { name: "Servers" })
      await until(async () => (await servers.inputValue().catch(() => "")) === `${A}\n${B}`, "Settings read the servers' text")
      await servers.fill(A)
      daemon.addPastedServers("mine", "trojan://pw-c@c.example.net:443?sni=c.example.net#Charlie")
      /* Under the dialog the list's entry counts the server added: the page has seen their revision. */
      await until(async () => /^Mine\s+3\b/.test(await page.locator('a[href$="/sources/mine"]').innerText()), "the page sees the server added")
      assert.equal(await servers.inputValue(), A, "the typing stays")
      await sourceSave(page).click()
      await toast(page, "changed elsewhere").waitFor()
      assert.deepEqual(requests("PUT", "api/sources/mine").map((r) => r.ifMatch), ['"1"'], "the Save names the revision its text was shown at")
      assert.deepEqual(daemon.catalogue().filter((l) => l.source === "mine" && l.presence === "present").map((l) => l.label).sort(), ["Alpha", "Bravo", "Charlie"],
        "the server added since stands")
    } finally {
      await close()
    }
  })

  test("17. a subscription's Save refused for one changed field rings that field with the reason under it; refused with two changed it is a toast, and the dialog stays as typed", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      await page.route("**/api/sources/aurora", (r) => (r.request().method() !== "PUT" ? r.continue()
        : r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "badUserAgent", message: "A User-Agent is one line of at most 200 characters." }) })))
      await settingsDialog(page).getByRole("button", { name: "Advanced" }).click()
      await settingsDialog(page).getByRole("combobox", { name: "User-Agent" }).click()
      await page.getByRole("option", { name: "Custom" }).click()
      const agent = settingsDialog(page).getByLabel("Custom User-Agent")
      await agent.fill("Mine/1.0")
      await sourceSave(page).click()
      await until(async () => (await agent.getAttribute("aria-invalid")) === "true", "the User-Agent ringed")
      assert.equal(await page.locator(`[id="${await agent.getAttribute("aria-describedby")}"]`).innerText(), "Bad User-Agent")
      assert.equal(await settingsDialog(page).locator("[data-slot=field-error]").count(), 1, "once")
      assert.equal(await toast(page, "").count(), 0)
      await agent.fill("Mine/2.0")
      await refreshRadio(page, "12h").click()
      await sourceSave(page).click()
      await toast(page, "bad User-Agent").waitFor()
      assert.equal(await settingsDialog(page).locator("[data-slot=field-error]").count(), 0, "a refusal that names no one field is the toast")
      assert.equal(await agent.inputValue(), "Mine/2.0", "the dialog stays as typed")
      assert.equal(await refreshRadio(page, "12h").getAttribute("aria-checked"), "true")
    } finally {
      await close()
    }
  })

  test("17. a refusal of the one field a Save changed stands under it after another writer moved a field it didn't touch", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      const { revision } = await (await fetch(daemon.url + "api/state")).json()
      let refuse = false
      await page.route("**/api/sources/aurora", (r) => (r.request().method() !== "PUT" ? r.continue() : !refuse ? r.abort() : r.fulfill(badAgent(revision))))
      const agent = await customAgent(page, "A".repeat(201))
      await sourceSave(page).click()
      const said = await noAnswer(page)
      await changeAuroraUnheard({ refreshEverySeconds: 43200 })
      daemon.changeSlot("eu", { name: "EU later" })
      await until(async () => (await refreshRadio(page, "12h").getAttribute("aria-checked")) === "true", "the other writer's Refresh read")
      refuse = true
      await said.getByRole("button", { name: "Retry" }).click()
      await until(async () => (await agent.getAttribute("aria-invalid")) === "true", "the User-Agent ringed")
      assert.equal(await page.locator(`[id="${await agent.getAttribute("aria-describedby")}"]`).innerText(), "Bad User-Agent")
      assert.equal(await toast(page, "bad User-Agent").count(), 0, "and no toast")
      assert.equal(await sourceSave(page).isDisabled(), true, "Save waits for the next edit")
      assert.equal(await refreshRadio(page, "12h").getAttribute("aria-checked"), "true", "Refresh is the other writer's")
    } finally {
      await close()
    }
  })

  test("17. a Save's refusal that arrives after its fields were edited since is a toast, and the new draft stays saveable", async () => {
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      await openAurora(page)
      let refuse = false
      await page.route("**/api/sources/aurora", (r) => (r.request().method() !== "PUT" ? r.continue() : !refuse ? r.abort() : r.fulfill(badAgent(1))))
      const dialog = settingsDialog(page)
      const original = daemon.source("aurora").origin.userAgent
      const agent = await customAgent(page, "A".repeat(201))
      await sourceSave(page).click()
      const said = await noAnswer(page)
      const url = dialog.getByLabel("URL", { exact: true })
      await url.fill("https://aurora.example/other")
      await agent.fill(original)
      refuse = true
      await said.getByRole("button", { name: "Retry" }).click()
      await toast(page, "bad User-Agent").waitFor()
      assert.equal(await dialog.locator("[data-slot=field-error]").count(), 0, "no field holds a refusal of what it no longer says")
      assert.equal(await url.getAttribute("aria-invalid"), null, "the URL typed since isn't ringed")
      assert.equal(await sourceSave(page).isEnabled(), true, "and it can be saved")
    } finally {
      await close()
    }
  })

  test("17. a source's Delete refused as referenced is the Delete's alone: its settings opened after the Delete is cancelled show no refusal", async () => {
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const dialog = page.getByRole("alertdialog")
      const confirm = dialog.getByRole("button", { name: "Delete", exact: true })
      await until(() => confirm.isEnabled(), "Delete enables")
      daemon.changeSlot("eu", { exit: { kind: "source", source: "aurora" } }, { announce: false })
      await confirm.click()
      await dialog.getByRole("region", { name: "Used by" }).getByText("EU", { exact: true }).waitFor()
      await dialog.getByRole("button", { name: "Cancel" }).click()
      await dialog.waitFor({ state: "detached" })
      await openAurora(page)
      assert.equal(await settingsDialog(page).locator("[data-slot=field-error]").count(), 0, "no refusal under the settings")
      assert.equal(await settingsDialog(page).getByText(/Used by/).count(), 0, "the Delete's words stay with the Delete")
      assert.equal(await sourceSave(page).getAttribute("aria-busy"), null)
    } finally {
      await close()
    }
  })

  test("17. a source's Save whose conflict leaves no difference is no conflict: another writer stored the same refresh, and the dialog closes with no toast", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      await refreshRadio(page, "12h").click()
      let theirs = false
      await page.route("**/api/sources/aurora", async (r) => {
        if (r.request().method() === "PUT" && !theirs) {
          theirs = true
          await changeAuroraUnheard({ refreshEverySeconds: 43200 })
        }
        await r.continue()
      })
      await sourceSave(page).click()
      await until(() => requests("PUT", "api/sources/aurora").some((r) => r.status === 412), "the daemon finds another writer's")
      await settingsDialog(page).waitFor({ state: "detached" })
      await page.waitForTimeout(300)
      assert.equal(await toast(page, "").count(), 0, "nothing to say")
      assert.equal(requests("PUT", "api/sources/aurora").length, 1)
    } finally {
      await close()
    }
  })

  test("17. a source's Save over another writer's is a conflict: untouched fields take what is stored, the draft stays, and the toast names the touched field that moved, never the URL", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      await refreshRadio(page, "12h").click()
      await settingsDialog(page).getByLabel("URL", { exact: true }).fill("https://mine.example/sub")
      await changeAuroraUnheard({ paused: true, userAgent: "Other/1.0" })
      await sourceSave(page).click()
      const said = toast(page, "changed elsewhere")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "Aurora changed elsewhere Refresh off · Save again to apply", "the refresh that moved, as stored; the URL never")
      assert.doesNotMatch(await said.innerText(), /mine\.example|example/, "no URL")
      await until(async () => (await refreshRadio(page, "Off").getAttribute("aria-checked")) === "false" && (await refreshRadio(page, "12h").getAttribute("aria-checked")) === "true", "the draft stays")
      assert.equal(await sourceSave(page).isEnabled(), true)
      await sourceSave(page).click()
      await until(() => daemon.source("aurora").origin.refreshEverySeconds === 43200, "Save sends the draft over what is stored")
      assert.equal(daemon.source("aurora").origin.paused, false, "the reader's refresh, one field, over theirs")
      assert.equal(daemon.source("aurora").origin.userAgent, "Other/1.0", "the other writer's User-Agent, untouched here, stands")
      assert.equal(daemon.secrets("aurora").url, "https://mine.example/sub")
    } finally {
      await close()
    }
  })

  test("17. a source's settings save from their dialog with no rule, the tab has no Save and no settings, and Refresh off pauses the source", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await rowOf(page, "Paris").waitFor()
      for (const name of ["URL", "User-Agent"]) assert.equal(await page.getByLabel(name, { exact: true }).count(), 0, `no ${name} on the tab`)
      assert.equal(await page.getByRole("radiogroup", { name: "Refresh" }).count(), 0, "no Refresh on the tab")
      assert.equal(await page.getByRole("button", { name: /^(Save|Discard)$/ }).count(), 0, "no Save and no Discard on the tab")
      await page.getByRole("button", { name: "Settings for Aurora" }).click()
      const dialog = page.getByRole("dialog", { name: "Settings" })
      await dialog.getByLabel("URL", { exact: true }).waitFor()
      await dialog.getByRole("radiogroup", { name: "Refresh" }).getByRole("radio", { name: "Off" }).click()
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/sources/aurora").length === 1, "the save")
      const body = JSON.parse(requests("PUT", "api/sources/aurora")[0].body)
      assert.deepEqual(Object.keys(body).toSorted(), ["name", "origin"])
      assert.equal(body.origin.paused, true)
      await dialog.waitFor({ state: "hidden" })
      await page.getByRole("button", { name: "Settings for Aurora" }).click()
      assert.equal(await dialog.getByRole("radio", { name: "Off" }).getAttribute("aria-checked"), "true")
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
      const settings = page.getByRole("button", { name: "Settings for Aurora" })
      await until(() => settings.evaluate((el) => el === document.activeElement), "focus returns to Settings")
      await refreshButton(page).focus()
      const paused = card(page).locator('[data-slot="row"]').filter({ has: page.getByText("Refresh", { exact: true }) })
      await paused.getByText("Off", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. every server a source lists shows on All servers and on its source's tab, none dimmed and none ticked", async () => {
    daemon.set({ catalogue: [server("l-ams", "Amsterdam", "NL", 15), server("l-ori", "EDGE-Amsterdam", "NL", 40)] })
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "EDGE-Amsterdam").waitFor()
      await nav(page).locator(`a[href$="/sources/aurora"]`).click()
      const row = rowOf(page, "EDGE-Amsterdam")
      await row.waitFor()
      assert.doesNotMatch(await row.getAttribute("class"), /opacity-50/)
      assert.equal(await page.getByRole("checkbox").count(), 0, "a source's tab has no boxes")
      assert.doesNotMatch(await page.locator("main").innerText(), /kept/i, "nothing says kept")
    } finally {
      await close()
    }
  })

  test("17. at 390 px a server's name keeps a readable width beside its status words, and opens its details", async () => {
    const lost = server("l-ams", "Amsterdam", "NL", 15, { presence: "missing", udp: "failed", missingSince: new Date().toISOString() })
    /* A tick of a group whose box is set names it, so it stays in sight while missing. */
    daemon.set({
      catalogue: [lost, server("l-fra", "Frankfurt", "DE", 9), server("l-par", "Paris", "FR", 19)],
      groups: new Map(daemon.groups().map((g) => [g.id, { ...g, members: { ...g.members, box: "ticked" }, ticked: [...new Set([...g.ticked, "l-ams"])] }])),
    })
    const { page, close } = await open("sources/aurora", { width: 390 })
    try {
      const name = page.getByRole("button", { name: "Amsterdam", exact: true })
      await name.waitFor()
      assert.ok((await name.boundingBox()).width >= 60, `the name is ${(await name.boundingBox()).width}px wide`)
      assert.ok(await rowOf(page, "Amsterdam").getByText("Missing", { exact: true }).count(), "the status words are still there, truncated")
      const [words, cell] = await rowOf(page, "Amsterdam").getByText("Missing", { exact: true }).locator("..").evaluate((el) => [el.getBoundingClientRect().right, el.closest("td").getBoundingClientRect().right])
      assert.ok(words <= cell + 0.5, `the status words give way inside the name's cell: they end at ${words}px, the cell at ${cell}px`)
      assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), "no sideways scrolling")
      await name.click()
      await page.getByRole("dialog").getByText("Amsterdam", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. a source can be added as pasted text, which no page shows again but its own Settings, read as they open", async () => {
    const { page, close } = await open("servers")
    try {
      await addMenu(page, "Source")
      const dialog = page.getByRole("dialog")
      await dialog.getByLabel("URL or servers", { exact: true }).fill("trojan://pw@paste.example.net:443#Paste one")
      await dialog.getByLabel("Name").fill("Pasted")
      assert.equal(requests("POST", "api/sources/preview").length, 0, "pasted text goes out only with Add")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await dialog.waitFor({ state: "hidden" })
      const stored = daemon.sources().find((s) => s.name === "Pasted")
      assert.equal(stored.origin.kind, "manual")
      assert.doesNotMatch(await page.locator("body").innerText(), /paste\.example\.net/)
      await nav(page).getByRole("link", { name: /Pasted/ }).click()
      await page.getByRole("button", { name: "Settings for Pasted" }).click()
      const text = page.getByRole("dialog", { name: "Settings" }).locator(`[id="source-${stored.id}-text"]`)
      await text.waitFor()
      await until(async () => (await text.inputValue()) === "trojan://pw@paste.example.net:443#Paste one", "its Settings read its text")
      assert.equal(await page.getByLabel("URL").count(), 0, "a source can't change origin")
    } finally {
      await close()
    }
  })

  test("17. a source's Delete lists each slot it would be refused for with its own Exit; repointing one there is its write, Pending in the place kept at the row's end, and takes the row away, the dialog's Cancel then Close; then Removes names what goes, and Delete takes the source", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const dialog = page.getByRole("alertdialog")
      const usedBy = dialog.getByRole("region", { name: "Used by" })
      await usedBy.getByText("EU", { exact: true }).waitFor()
      const remove = dialog.getByRole("button", { name: "Delete", exact: true })
      assert.equal(await remove.isDisabled(), true, "Delete waits while a slot would refuse it")
      assert.equal(await shownWords(usedBy.getByRole("combobox", { name: "Exit of EU" })), "Select new exit", "doomed group exit asks for a new exit instead of prefilling itself")
      assert.match(await usedBy.locator("li").filter({ hasText: "EU" }).innerText(), /EU · on All Aurora/, "names the doomed group currently backing the slot")
      assert.equal(await dialog.getByRole("region", { name: "Removes" }).count(), 0)
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/eu", async (r) => { await held; await r.continue() }, { times: 1 })
      const select = usedBy.getByRole("combobox", { name: "Exit of EU" })
      let before = null
      await until(async () => {
        const now = await select.boundingBox()
        const still = before !== null && now.x === before.x && now.width === before.width
        before = now
        return still
      }, "the dialog has opened to its size")
      await usedBy.getByRole("combobox", { name: "Exit of EU" }).click()
      await page.locator("[data-radix-popper-content-wrapper]").locator('[data-value="direct"]').click()
      await usedBy.getByLabel("Repointing EU").waitFor()
      const during = await usedBy.getByRole("combobox", { name: "Exit of EU" }).boundingBox()
      assert.deepEqual([during.x, during.width], [before.x, before.width], "the spinner takes the place the row kept for it, and the select doesn't move")
      assert.equal(await usedBy.getByRole("combobox", { name: "Exit of EU" }).getAttribute("aria-disabled"), "true", "the row takes no second pick")
      assert.equal(await shownWords(usedBy.getByRole("combobox", { name: "Exit of EU" })), "Direct", "it shows the pick at full strength")
      assert.equal(await dialog.getByRole("button", { name: "Cancel", exact: true }).count(), 1, "nothing saved yet: Cancel")
      release()
      await usedBy.waitFor({ state: "detached" })
      assert.deepEqual(daemon.slot("eu").exit, { kind: "direct" }, "the slot repointed")
      await dialog.getByRole("button", { name: "Close", exact: true }).waitFor()
      assert.equal(await dialog.getByRole("button", { name: "Cancel", exact: true }).count(), 0, "saved, the way out undoes nothing, so it is Close")
      const removes = dialog.getByRole("region", { name: "Removes" })
      assert.equal((await removes.innerText()).replace(/\s+/g, " ").trim(), "Servers 3 All Aurora Group", "its servers as a count and the group by name")
      await until(() => remove.isEnabled(), "Delete enables")
      await remove.click()
      await until(() => new URL(page.url()).pathname === BASE + "servers", "back to All servers")
      assert.equal(daemon.source("aurora"), undefined)
      assert.equal(await toast(page, "").count(), 0, "a delete that landed says nothing")
    } finally {
      await close()
    }
  })

  test("17. a Delete refused for a slot the view doesn't list yet stands in the dialog: its blockers Pending while read, the failed read with Retry, and Delete takes no press until they are read", async () => {
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const dialog = page.getByRole("alertdialog")
      const remove = dialog.getByRole("button", { name: "Delete", exact: true })
      await dialog.getByRole("region", { name: "Removes" }).waitFor()
      await until(() => remove.isEnabled(), "Delete enables")
      daemon.changeSlot("eu", { exit: { kind: "source", source: "aurora" } }, { announce: false })
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/state", async (r) => { await held; await r.fulfill({ status: 502, body: "Bad Gateway" }) })
      await remove.click()
      await until(() => daemon.log().some((r) => r.method === "DELETE" && r.status === 409), "the daemon refuses the delete")
      const usedBy = dialog.getByRole("region", { name: "Used by" })
      await usedBy.locator("[data-slot=skeleton]").first().waitFor()
      assert.equal(await dialog.getByRole("region", { name: "Removes" }).count(), 0, "nothing says the source is free")
      assert.equal(await remove.isDisabled(), true, "Delete takes no press while its blockers are read")
      assert.equal(await remove.getAttribute("aria-busy"), "true", "and is Pending")
      release()
      const failed = usedBy.getByRole("alert")
      await failed.getByText("HTTP 502", { exact: true }).waitFor()
      assert.equal(await remove.isDisabled(), true, "Delete takes no press while its blockers are unread")
      await page.unroute("**/api/state")
      await failed.getByRole("button", { name: "Retry" }).click()
      await usedBy.getByRole("combobox", { name: "Exit of EU" }).waitFor()
      assert.equal(await remove.isDisabled(), true, "read, the blocker holds Delete back")
      assert.equal(await toast(page, "").count(), 0, "the refusal stands in the dialog alone")
      assert.ok(daemon.source("aurora"))
    } finally {
      await close()
    }
  })

  test("17. a source's Delete refused for a slot whose read lands older than the refusal reads the view again until EU's row stands, Delete held back", () =>
    deleteRefusedOverAnOldRead("sources/aurora", "Aurora", { kind: "source", source: "aurora" }))

  test("a source's Delete pressed over a view another writer has outdated deletes nothing, and asks again over what is stored", () =>
    staleDeleteAsksAgain("sources/aurora", "Aurora", (name) => daemon.renameSource("aurora", name), () => daemon.source("aurora")))

  test("17. a Delete with no answer for 30 s is its toast over the open dialog, whose Retry takes the press and sends the delete again under its key, the dialog staying", async () => {
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("sources/aurora", { clock: true })
    try {
      const sent = []
      let down = true
      await page.route("**/api/sources/aurora", (r) => {
        if (r.request().method() !== "DELETE") return r.continue()
        sent.push(r.request().headers()["idempotency-key"])
        return down ? r.abort() : r.continue()
      })
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const dialog = page.getByRole("alertdialog")
      await dialog.getByRole("region", { name: "Removes" }).waitFor()
      await dialog.getByRole("button", { name: "Delete", exact: true }).click()
      await page.clock.fastForward(31_000)
      const said = toast(page, "timed out")
      await said.waitFor()
      const before = sent.length
      await said.getByRole("button", { name: "Retry" }).click({ timeout: 2_000 })
      await until(() => sent.length > before, "Retry sends the delete again")
      assert.equal(await dialog.isVisible(), true, "the dialog stays under the toast")
      down = false
      await page.clock.fastForward(1_000)
      await until(() => new URL(page.url()).pathname === BASE + "servers", "the resend lands and the tab leaves")
      assert.equal(new Set(sent).size, 1, "one key for every attempt")
    } finally {
      await close()
    }
  })

  test("17. after a Delete has taken its source to All servers, another source picked opens and stays open", async () => {
    daemon.addAcme()
    daemon.changeSlot("eu", { exit: { kind: "direct" } })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click()
      await until(() => new URL(page.url()).pathname === BASE + "servers", "back to All servers")
      const visits = []
      page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) visits.push(new URL(frame.url()).pathname) })
      await nav(page).locator(`a[href="${BASE}sources/acme"]`).click()
      await headingOf(page).getByText("Acme", { exact: true }).waitFor()
      await page.waitForTimeout(300)
      assert.deepEqual(visits, [BASE + "sources/acme"], "the pick opens its tab, and nothing sends it back")
    } finally {
      await close()
    }
  })

  test("17. a provider's 2h makes seven Refresh choices in a source's Settings, each clear of the next at 1280 and 360 px, and the group as wide as its choices", async () => {
    const a = daemon.source("aurora")
    daemon.set({ sources: new Map([...daemon.sources().map((x) => [x.id, x]), ["aurora", { ...a, origin: { ...a.origin, refreshEverySeconds: 0, provider: { ...a.origin.provider, suggestedRefreshSeconds: 7200 } } }]]) })
    const { page, close } = await open("sources/aurora", { width: 1280 })
    try {
      await page.getByRole("button", { name: "Settings for Aurora" }).click()
      await refreshRadio(page, "2h").waitFor()
      assert.equal(await refreshRadio(page, "2h").getAttribute("aria-checked"), "true", "the provider's 2h is the one on")
      for (const width of [1280, 360]) {
        await page.setViewportSize({ width, height: 800 })
        const laid = await refreshLayout(settingsDialog(page).getByRole("radiogroup", { name: "Refresh" }))
        assertRefreshLaidOut(laid, ["1h", "2h", "3h", "6h", "12h", "24h", "Off"], `${width} px`)
      }
    } finally {
      await close()
    }
  })
})

describe("adding a source", () => {
  test("17. Add offers Source, Group and Route, and Add source is one field that names no kind: a URL shows a link and Advanced, share links a list and their count, other text the list alone", async () => {
    const { page, close } = await open("servers")
    try {
      await nav(page).getByRole("button", { name: "Add", exact: true }).click()
      assert.deepEqual(await page.getByRole("menuitem").allInnerTexts(), ["Source", "Group", "Route"])
      await page.getByRole("menuitem", { name: "Source", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Add source" })
      const field = dialog.getByLabel("URL or servers", { exact: true })
      await field.waitFor()
      const mark = dialog.locator("[data-slot=field] [role=img]")
      const assertMarkCentered = async () => {
        const offset = await mark.locator("svg").evaluate((icon) => {
          const center = ({ top, height }) => top + height / 2
          return center(icon.getBoundingClientRect()) - center(icon.closest("[data-slot=input-group]").getBoundingClientRect())
        })
        assert.ok(Math.abs(offset) < 1, `source icon offset by ${offset}px`)
      }
      const advanced = dialog.getByRole("button", { name: "Advanced" })
      const name = dialog.getByLabel("Name", { exact: true })
      assert.equal(await mark.count(), 0, "an empty field has no mark")
      await field.fill("https://sub.example.com/api/sub/abc")
      assert.equal(await mark.getAttribute("aria-label"), "URL")
      assert.equal(await mark.getAttribute("title"), "URL")
      await assertMarkCentered()
      await advanced.waitFor()
      await advanced.click()
      const split = dialog.getByRole("switch", { name: "Separate Reality servers by SNI" })
      assert.equal(await split.isChecked(), false)
      await split.click()
      assert.equal(await split.isChecked(), true)
      await split.click()
      assert.equal(await name.count(), 0, "a subscription's name follows its provider")
      await field.fill("vless://a@nl.example.net:443#NL\nss://b@de.example.net:8388#DE\ntrojan://c@se.example.net:443#SE")
      assert.equal(await mark.getAttribute("aria-label"), "3 links")
      await assertMarkCentered()
      assert.equal(await shownWords(mark), "3")
      assert.equal(await advanced.count(), 0, "pasted servers have nothing to fetch")
      await name.waitFor()
      await field.fill("proxies:\n  - name: NL\n    type: vless")
      assert.equal(await mark.getAttribute("aria-label"), "Pasted text")
      assert.equal(await shownWords(mark), "", "no count for Clash, sing-box or Xray text")
      await field.fill("http://sub.example.com/api/sub/abc")
      assert.equal(await dialog.locator("[data-slot=field-error]").innerText(), "Must start with https://")
      await pressOver(dialog.getByRole("button", { name: "Add", exact: true }), field)
      assert.doesNotMatch(await dialog.innerText(), /Subscription|Server Links|Pasted/, "no kind is named")
    } finally {
      await close()
    }
  })

  test("17. Add refuses only one http URL: one https URL is a subscription, and Clash or sing-box text with a URL in it, or share links with a URL among them, go to the daemon as pasted", async () => {
    const paste = (file) => readFileSync(new URL(`../paste/${file}`, import.meta.url), "utf8")
    const { page, close } = await open("servers", { width: 1280, theme: "light" })
    try {
      await addMenu(page, "Source")
      const dialog = page.getByRole("dialog", { name: "Add source" })
      const field = dialog.getByLabel("URL or servers", { exact: true })
      const mark = dialog.locator("[data-slot=field] [role=img]")
      const add = dialog.getByRole("button", { name: "Add", exact: true })
      const error = dialog.locator("[data-slot=field-error]")
      const name = dialog.getByLabel("Name", { exact: true })
      for (const [what, text, kind] of [
        ["one URL with a trailing newline and spaces", "https://sub.example.com/api/sub/abc  \n  \n", "URL"],
        ["the review's Clash document", paste("clash-url-line.yaml"), "Pasted text"],
        ["a sing-box document with a URL in it", paste("sing-box-url.json"), "Pasted text"],
        ["share links with a URL line among them", "vless://a@nl.example.net:443#NL\nhttps://sub.example.com/x\ntrojan://c@se.example.net:443#SE", "2 links"],
      ]) {
        await field.fill(text)
        assert.equal(await mark.getAttribute("aria-label"), kind, what)
        assert.equal(await error.count(), 0, `${what}: nothing under the field`)
        if (kind !== "URL") await name.fill("Pasted")
        assert.equal(await add.isEnabled(), true, `${what}: Add takes it`)
      }
      await field.fill(paste("clash-url-line.yaml"))
      await name.fill("Clash")
      await add.click()
      await until(() => daemon.sources().some((x) => x.name === "Clash"), "the Clash document is added")
      const put = daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(BASE + "api/sources/")).at(-1)
      assert.deepEqual(JSON.parse(put.body).origin, { kind: "manual", text: paste("clash-url-line.yaml") }, "as pasted")
    } finally {
      await close()
    }
  })

  const addDialogOf = (page) => page.getByRole("dialog", { name: "Add source" })
  const sourcePuts = () => daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(BASE + "api/sources/"))
  const addedIds = () => daemon.sources().map((x) => x.id).filter((id) => id !== "aurora")

  test("17. Add over nothing marks the box, over a paste its name, and Enter in the name adds it; Add servers and Edit server mark an empty box", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await addMenu(page, "Source")
      const dialog = addDialogOf(page)
      const add = dialog.getByRole("button", { name: "Add", exact: true })
      const field = dialog.getByLabel("URL or servers", { exact: true })
      assert.equal(await dialog.getByText("URL or servers", { exact: true }).isVisible(), true, "its label in sight")
      await field.fill("vless://a@nl.example.net:443#NL")
      const name = dialog.getByLabel("Name", { exact: true })
      await name.waitFor()
      await field.fill("")
      assert.equal(await dialog.getByRole("alert").count(), 0, "nothing is marked before a press")
      await pressOver(add, field)
      assert.deepEqual(await dialog.getByRole("alert").allInnerTexts(), ["Required"])
      await field.fill("vless://a@nl.example.net:443#NL")
      assert.deepEqual([await field.getAttribute("aria-invalid"), await name.getAttribute("aria-invalid")], [null, "true"], "what is still missing is marked")
      await pressOver(add, name)
      await name.fill("Mine")
      await name.press("Enter")
      await dialog.waitFor({ state: "detached" })
      await headingOf(page).getByRole("button", { name: "Rename Mine" }).waitFor()
      const id = new URL(page.url()).pathname.split("/").at(-1)

      await page.getByRole("main").getByRole("button", { name: "Add", exact: true }).click()
      const more = page.getByRole("dialog", { name: "Add servers" })
      await pressOver(more.getByRole("button", { name: "Add", exact: true }), more.getByRole("textbox", { name: "Servers" }))
      await page.keyboard.press("Escape")
      await more.waitFor({ state: "detached" })

      await rowOf(page, "NL").getByRole("button", { name: "Edit NL" }).click()
      const edit = page.getByRole("dialog", { name: "Edit server" })
      const text = edit.getByRole("textbox", { name: "Server" })
      await until(async () => (await text.inputValue().catch(() => "")) !== "", "its text read")
      await text.fill("")
      await pressOver(edit.getByRole("button", { name: "Save", exact: true }), text)
      assert.deepEqual(await edit.getByRole("alert").allInnerTexts(), ["Required"])
      assert.equal(requests("PUT", `api/sources/${id}`).length, 1, "the source once")
    } finally {
      await close()
    }
  })

  test("17. while Add is out the dialog is Pending and nothing closes it, Cancel, ×, Escape or a click outside; answered, it closes onto the new source", async () => {
    const { page, close } = await open("servers")
    try {
      await addMenu(page, "Source")
      const dialog = addDialogOf(page)
      const field = dialog.getByLabel("URL or servers", { exact: true })
      await field.fill("https://sub.example.com/api/sub/abc")
      let release
      const held = new Promise((done) => { release = done })
      await page.route(/\/api\/sources\/[^/]+$/, async (r) => { if (r.request().method() === "PUT") await held; await r.continue() })
      const add = dialog.getByRole("button", { name: "Add", exact: true })
      await add.click()
      assert.equal(await add.getAttribute("aria-busy"), "true", "Add is Pending")
      assert.equal(await add.isDisabled(), true, "and takes no second press")
      assert.equal(await field.getAttribute("readonly"), "", "the field read-only")
      assert.equal(await dialog.getByRole("button", { name: "Cancel" }).isDisabled(), true)
      assert.equal(await dialog.getByRole("button", { name: "Close" }).isDisabled(), true, "its × off")
      assert.equal(await dialog.getByRole("button", { name: "Advanced" }).isDisabled(), true)
      await page.keyboard.press("Escape")
      await page.mouse.click(5, 5)
      assert.equal(await dialog.isVisible(), true, "Escape and a click outside leave it")
      release()
      await dialog.waitFor({ state: "hidden" })
      const [id] = addedIds()
      await page.waitForURL(new RegExp(`/sources/${id}$`))
      await until(() => page.evaluate(() => document.activeElement?.tagName === "H1"), "desktop Add lands focus on the new source's h1")
      assert.equal(await toast(page, "").count(), 0, "no toast: the new source is in sight")
    } finally {
      await close()
    }
  })

  test("17. an add with no answer for 30 s: the field editable with Request timed out under it and its Retry, no toast, and Add unchanged sends the same request under the same key, making one source", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      await addMenu(page, "Source")
      const dialog = addDialogOf(page)
      const field = dialog.getByLabel("URL or servers", { exact: true })
      await field.fill("https://sub.example.com/api/sub/abc")
      let down = true
      await page.route(/\/api\/sources\/[^/]+$/, (r) => (r.request().method() === "PUT" && down ? r.abort() : r.continue()))
      const add = dialog.getByRole("button", { name: "Add", exact: true })
      await add.click()
      await page.clock.fastForward(31_000)
      const line = dialog.getByText("Request timed out", { exact: true })
      await line.waitFor()
      assert.equal(await toast(page, "timed out").count(), 0, "the dialog says it, and no toast does")
      await dialog.getByRole("button", { name: "Retry" }).waitFor()
      assert.equal(await field.getAttribute("readonly"), null, "the field editable again")
      assert.match(await field.getAttribute("aria-describedby"), /no-answer/)
      down = false
      await add.click()
      await dialog.waitFor({ state: "hidden" })
      const puts = sourcePuts()
      assert.equal(new Set(puts.map((r) => r.idempotencyKey)).size, 1, "the same key throughout")
      assert.equal(new Set(puts.map((r) => r.path)).size, 1, "at the same id")
      assert.equal(addedIds().length, 1, "one source")
      assert.equal(await toast(page, "timed out").count(), 0, "no toast after")
    } finally {
      await close()
    }
  })

  test("17. an add that landed though every answer was lost is found by the fresh read at 30 s: the dialog closes onto it, one source", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      await addMenu(page, "Source")
      const dialog = addDialogOf(page)
      await dialog.getByLabel("URL or servers", { exact: true }).fill("https://sub.example.com/api/sub/abc")
      await page.route(/\/api\/sources\/[^/]+$/, async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        await r.fetch()
        await r.abort("connectionreset")
      })
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await page.clock.fastForward(31_000)
      await dialog.waitFor({ state: "hidden" })
      const [id] = addedIds()
      await page.waitForURL(new RegExp(`/sources/${id}$`))
      assert.equal(addedIds().length, 1, "one source")
      assert.equal(new Set(sourcePuts().map((r) => r.idempotencyKey)).size, 1, "every attempt under one key")
      assert.equal(sourcePuts().filter((r) => r.status === 200 && !r.replayed).length, 1, "committed once")
    } finally {
      await close()
    }
  })

  test("17. an add whose first try landed unheard: edited after Request timed out it is a new add, at a new id under a new key, so it makes a second source; one try that never landed makes one", async () => {
    for (const firstLanded of [true, false]) {
      daemon.reset()
      const { page, close } = await open("servers", { clock: true })
      try {
        await addMenu(page, "Source")
        const dialog = addDialogOf(page)
        const field = dialog.getByLabel("URL or servers", { exact: true })
        await field.fill("https://first.example/sub")
        const sent = []
        page.on("request", (r) => { if (r.method() === "PUT" && /\/api\/sources\/[^/]+$/.test(r.url())) sent.push({ path: new URL(r.url()).pathname, key: r.headers()["idempotency-key"], url: JSON.parse(r.postData()).origin.url }) })
        let lost = true
        let reads = true
        await page.route(/\/api\/sources\/[^/]+$/, async (r) => {
          if (r.request().method() !== "PUT" || !lost) return r.continue()
          if (firstLanded) await r.fetch()
          await r.abort("connectionreset")
        })
        await page.route("**/api/state", (r) => (reads ? r.continue() : r.abort()))
        reads = !firstLanded
        await dialog.getByRole("button", { name: "Add", exact: true }).click()
        await page.clock.fastForward(31_000)
        await dialog.getByText("Request timed out", { exact: true }).waitFor()
        lost = false
        await field.fill("https://second.example/sub")
        await dialog.getByRole("button", { name: "Add", exact: true }).click()
        reads = true
        await dialog.waitFor({ state: "hidden" })
        const first = sent.filter((r) => r.url === "https://first.example/sub")
        const second = sent.filter((r) => r.url === "https://second.example/sub")
        assert.notEqual(first[0].path, second[0].path, "a new id")
        assert.notEqual(first[0].key, second[0].key, "under a new key")
        assert.equal(new Set(first.map((r) => r.key)).size, 1, "the first try's attempts under one key")
        assert.equal(addedIds().length, firstLanded ? 2 : 1, firstLanded ? "the first landed, so two" : "the first never landed, so one")
        assert.equal(sourcePuts().filter((r) => r.status === 200 && !r.replayed).length, addedIds().length, "no request committed twice")
      } finally {
        await close()
      }
    }
  })

  test("17. a name another source has is the ringed field with Name in use under it, once, and Add sends nothing; a rename to it stays open and ringed, Enter refused, and its × puts the old name back; a source's own name in other letters is no clash", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    try {
      await addMenu(page, "Source")
      const dialog = addDialogOf(page)
      await dialog.getByLabel("URL or servers", { exact: true }).fill("vless://a@nl.example.net:443#NL")
      const name = dialog.getByLabel("Name", { exact: true })
      await dialog.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
      const position = await name.boundingBox()
      await name.fill("acme")
      assert.equal(await name.getAttribute("aria-invalid"), "true")
      assert.deepEqual(await name.boundingBox(), position, "the field stays under the pointer when its error appears")
      assert.equal(await dialog.locator("[data-slot=field-error]").innerText(), "Name in use")
      assert.equal(await dialog.getByText("Name in use").count(), 1, "said once")
      await pressOver(dialog.getByRole("button", { name: "Add", exact: true }), name)
      await name.fill("Mine")
      assert.deepEqual(await name.boundingBox(), position, "correcting the name leaves the field in place")
      assert.equal(await name.getAttribute("aria-invalid"), null)
      await dialog.getByRole("button", { name: "Cancel" }).click()
      await page.goto(daemon.url + "sources/aurora")
      const field = page.getByRole("textbox", { name: /^Name of / })
      await page.getByRole("button", { name: "Rename Aurora" }).click()
      await field.fill("Acme")
      await page.getByText("In use", { exact: true }).waitFor()
      assert.equal(await field.getAttribute("aria-invalid"), "true")
      await field.press("Enter")
      assert.equal(await field.isVisible(), true, "Enter is refused")
      assert.equal(requests("PUT", "api/sources/aurora").length, 0)
      await page.getByRole("button", { name: "Cancel", exact: true }).click()
      await page.getByRole("button", { name: "Rename Aurora" }).waitFor()
      await page.getByRole("button", { name: "Rename Aurora" }).click()
      await field.fill("AURORA")
      assert.equal(await page.getByText("In use", { exact: true }).count(), 0, "its own name is no clash")
      await field.press("Enter")
      await until(() => daemon.source("aurora").name === "AURORA", "renamed")
    } finally {
      await close()
    }
  })

  test("17. an Add pressed again after no answer with its URL spaced is the same add, and the daemon's refusal of it stands under the field", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      await addMenu(page, "Source")
      const dialog = page.getByRole("dialog", { name: "Add source" })
      const field = dialog.getByLabel("URL or servers", { exact: true })
      let refuse = false
      const sent = []
      await page.route("**/api/sources/*", async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        sent.push({ key: r.request().headers()["idempotency-key"], url: r.request().url(), body: r.request().postData() })
        if (!refuse) return r.abort()
        const { revision } = await (await fetch(daemon.url + "api/state")).json()
        return r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": String(revision) }, body: JSON.stringify({ kind: "validation", reason: "notHttps", message: "The source URL must be an https address." }) })
      })
      await field.fill("https://example.invalid/%")
      const add = dialog.getByRole("button", { name: "Add", exact: true })
      await add.click()
      await page.clock.fastForward(31_000)
      await dialog.getByText("Request timed out", { exact: true }).waitFor()
      await field.fill("  https://example.invalid/%  ")
      refuse = true
      await add.click()
      const error = dialog.locator("[data-slot=field-error]")
      await error.waitFor()
      assert.equal(await error.innerText(), "Must start with https://", "under the field")
      assert.deepEqual([new Set(sent.map((w) => w.key)).size, new Set(sent.map((w) => w.url)).size, new Set(sent.map((w) => w.body)).size], [1, 1, 1], "the same request, at the same id, under its key")
      assert.equal(await add.isDisabled(), true, "Add waits for the next edit")
      assert.equal(await toast(page, "https").count(), 0, "no toast")
    } finally {
      await close()
    }
  })

  test("17. an add refused at a revision the view hasn't reached shows its refusal under the field at once, and the field takes typing again once the view reaches it", async () => {
    const { page, close } = await open("servers")
    try {
      await addMenu(page, "Source")
      const dialog = page.getByRole("dialog", { name: "Add source" })
      const field = dialog.getByLabel("URL or servers", { exact: true })
      const { revision } = await (await fetch(daemon.url + "api/state")).json()
      const free = daemon.holdReads("api/state")
      daemon.changeSlot("eu", { name: "EU later" }, { announce: false })
      await page.route("**/api/sources/*", (r) => (r.request().method() !== "PUT" ? r.continue()
        : r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": String(revision + 1) }, body: JSON.stringify({ kind: "validation", reason: "unreadableText", message: "That text isn't a list of servers this gateway can read." }) })))
      await field.fill("not a list of servers")
      await dialog.getByLabel("Name", { exact: true }).fill("Odd")
      const add = dialog.getByRole("button", { name: "Add", exact: true })
      await add.click()
      const error = dialog.locator("[data-slot=field-error]")
      await error.waitFor()
      assert.equal(await error.innerText(), "Unknown format", "under the field at once")
      assert.equal(await add.getAttribute("aria-busy"), "true", "past the view, Add is Pending while the view is read")
      free()
      await until(async () => (await add.getAttribute("aria-busy")) === null, "the view at the refusal frees the form")
      await field.fill("trojan://pw@odd.example:443#Odd")
      assert.equal(await error.count(), 0, "the field takes typing, and an edit clears the refusal")
      assert.equal(await toast(page, "").count(), 0, "no toast")
    } finally {
      await close()
    }
  })

  test("17. what the daemon refuses stays in the field with its refusal under it, not in a toast, until the next edit", async () => {
    const { page, close } = await open("servers")
    try {
      await addMenu(page, "Source")
      const dialog = page.getByRole("dialog", { name: "Add source" })
      const field = dialog.getByLabel("URL or servers", { exact: true })
      await field.fill("not a list of servers")
      await dialog.getByLabel("Name", { exact: true }).fill("Odd")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      const error = dialog.locator("[data-slot=field-error]")
      await until(async () => (await error.count()) > 0, "the refusal under the field")
      assert.equal(await error.innerText(), "Unknown format")
      assert.equal(await field.inputValue(), "not a list of servers", "the text stays")
      assert.equal(await field.getAttribute("aria-invalid"), "true")
      assert.equal(await toast(page, "That text").count(), 0, "no toast")
      await field.fill("trojan://pw@odd.example:443#Odd")
      assert.equal(await error.count(), 0, "an edit clears it")
    } finally {
      await close()
    }
  })

  test("Add source opens in the top fifth of a phone on its side, so pasted links have the room under it, and stays where it opened", async () => {
    const { page, close } = await open("servers", { width: 740, height: 360, touch: true })
    try {
      await page.getByRole("button", { name: "Menu" }).tap()
      await addMenu(page, "Source")
      const dialog = page.getByRole("dialog", { name: "Add source" })
      await dialog.waitFor()
      const at = () => dialog.evaluate(async (el) => {
        await Promise.allSettled(el.getAnimations().map((a) => a.finished))
        const { top, bottom } = el.getBoundingClientRect()
        return { top, under: innerHeight - bottom, scrolls: el.scrollHeight > el.clientHeight }
      })
      const opened = await at()
      assert.ok(opened.top <= 72 && opened.top >= 16, `it opens ${opened.top}px down`)
      await dialog.getByLabel("URL or servers", { exact: true }).fill(Array.from({ length: 14 }, (_, i) => `trojan://pw@s${i}.example.net:443#S${i}`).join("\n"))
      await until(async () => (await at()).scrolls, "14 links are more than the screen holds")
      const grown = await at()
      assert.equal(grown.top, opened.top, "its top stays")
      assert.ok(Math.abs(grown.under - 16) < 1, `it takes the room down to 16px off the edge: ${grown.under}`)
    } finally {
      await close()
    }
  })

  test("17. Add source's Refresh under Advanced is as wide as its choices, each clear of the next, at 1280 and 360 px", async () => {
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await addMenu(page, "Source")
      const dialog = page.getByRole("dialog", { name: "Add source" })
      await dialog.getByLabel("URL or servers", { exact: true }).fill("https://sub.example.com/api/sub/abc")
      await dialog.getByRole("button", { name: "Advanced" }).click()
      const group = dialog.getByRole("radiogroup", { name: "Refresh" })
      await group.waitFor()
      for (const width of [1280, 360]) {
        await page.setViewportSize({ width, height: 800 })
        assertRefreshLaidOut(await refreshLayout(group), ["1h", "3h", "6h", "12h", "24h", "Off"], `${width} px`)
      }
    } finally {
      await close()
    }
  })

  test("17. phone Delete with many blockers fades its scrolling edges, clears the fade on Tab, and keeps Delete inside the dialog on short phones", async () => {
    const base = daemon.slot("eu")
    const slots = new Map(Array.from({ length: 7 }, (_, i) => {
      const id = `eu-${i + 1}`
      return [id, { ...base, id, name: `Client ${i + 1}`, createdAt: new Date(Date.now() + i * 60_000).toISOString(), unifi: { ...base.unifi, name: `Client ${i + 1}`, interface: `pxa${i + 1}` } }]
    }))
    daemon.set({ slots })
    const { page, close } = await open("sources/aurora", { width: 390, height: 844, touch: true })
    try {
      await page.getByRole("button", { name: "More for Aurora" }).click()
      await page.getByRole("menuitem", { name: "Delete" }).click()
      const dialog = page.getByRole("alertdialog")
      const ul = dialog.locator("ul")
      await ul.waitFor()
      const metrics = await ul.evaluate((el) => ({ clientHeight: el.clientHeight, scrollHeight: el.scrollHeight, mask: getComputedStyle(el).maskImage }))
      assert.ok(metrics.scrollHeight > metrics.clientHeight, "7 blockers scroll on a phone")
      assert.ok(metrics.clientHeight <= Math.min(384, 844 * 0.6) + 1, `capped at min(24rem, 60svh): ${metrics.clientHeight}`)
      assert.match(metrics.mask, /(?:transparent|rgba\(0, 0, 0, 0\))\)$/, "bottom fades at scrollTop 0")
      assert.doesNotMatch(metrics.mask, /^linear-gradient\((?:to bottom,\s*)?(?:transparent|rgba\(0, 0, 0, 0\))/, "top does not fade at scrollTop 0")

      await ul.evaluate((el) => { el.scrollTop = Math.round((el.scrollHeight - el.clientHeight) / 2) })
      await until(async () => {
        const m = await ul.evaluate((el) => getComputedStyle(el).maskImage)
        return (m.match(/rgba\(0, 0, 0, 0\)|transparent/g) ?? []).length === 2
      }, "both edges fade mid-scroll")

      await ul.evaluate((el) => { el.scrollTop = el.scrollHeight })
      await until(async () => {
        const m = await ul.evaluate((el) => getComputedStyle(el).maskImage)
        return (m.match(/rgba\(0, 0, 0, 0\)|transparent/g) ?? []).length === 1 && !/(?:transparent|rgba\(0, 0, 0, 0\))\)$/.test(m)
      }, "only top fades at the bottom")

      // D2: Tabbing down clears the focused row's combobox out of the 32px bottom fade while more rows sit below.
      await ul.evaluate((el) => { el.scrollTop = 0 })
      const first = dialog.getByRole("combobox", { name: "Exit of Client 1" })
      await first.focus()
      for (let i = 0; i < 4; i++) await page.keyboard.press("Tab")
      const tabPos = await page.evaluate(() => {
        const list = document.querySelector("[role=alertdialog] ul")
        const active = document.activeElement
        const lr = list.getBoundingClientRect()
        const ar = active.getBoundingClientRect()
        return { label: active.getAttribute("aria-label"), gapBottom: Math.round(lr.bottom - ar.bottom), moreBelow: list.scrollHeight - list.scrollTop - list.clientHeight > 1 }
      })
      assert.equal(tabPos.label, "Exit of Client 5")
      if (tabPos.moreBelow) assert.ok(tabPos.gapBottom >= 31, `focused combobox clears the 32px bottom fade: ${JSON.stringify(tabPos)}`)

      // B1: on a short 320x568 phone, the dialog itself does not overflow and Delete stays fully inside the dialog and viewport.
      await page.setViewportSize({ width: 320, height: 568 })
      await until(async () => {
        const fit = await page.evaluate(() => {
          const d = document.querySelector("[role=alertdialog]")
          const del = [...d.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Delete")
          const dr = d.getBoundingClientRect()
          const br = del.getBoundingClientRect()
          return { overflow: d.scrollHeight - d.clientHeight, insideDialog: br.bottom <= dr.bottom + 1 && br.top >= dr.top - 1, insideViewport: br.bottom <= innerHeight }
        })
        return fit.overflow <= 1 && fit.insideDialog && fit.insideViewport
      }, "short 320x568 phone keeps Delete visible inside the dialog with zero outer scroll")
    } finally {
      await close()
    }
  })

  test("17. deleting a source shows Select new exit (not the doomed server) for clients and rules on servers inside that source, and names the current server clearly", async () => {
    const baseSlot = daemon.slot("eu")
    const deOnly = groupView("de-only", 1, { name: "DE only", members: { sources: { not: false, values: [] }, countries: { not: false, values: ["DE"] }, protocols: { not: false, values: [] }, include: "", exclude: "", box: null } }, [], daemon.catalogue())
    daemon.set({
      ...homeLibrary(),
      groups: new Map([...daemon.groups().map((g) => [g.id, g]), ["de-only", deOnly]]),
      slots: new Map([
        ["eu", baseSlot],
        ["nl", { ...baseSlot, id: "nl", name: "NL only", exit: { kind: "server", server: "l-ams" }, unifi: { ...baseSlot.unifi, name: "NL only", interface: "pxnl" } }],
      ]),
    })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const dialog = page.getByRole("alertdialog", { name: "Delete Aurora?" })
      await dialog.waitFor()
      const nlRow = dialog.locator("li").filter({ hasText: "NL only" })
      await nlRow.waitFor()
      assert.match(await nlRow.innerText(), /NL only · on Amsterdam/, "slot blocker names the doomed server it currently uses")
      assert.equal(await nlRow.getByRole("combobox", { name: "Exit of NL only" }).innerText(), "Select new exit", "single-server slot blocker never prefills the doomed server")
      await nlRow.getByRole("combobox", { name: "Exit of NL only" }).click()
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").getByText("DE only", { exact: true }).count(), 0, "replacement picker excludes groups that deleting this source would empty")
      await page.keyboard.press("Escape")
      const routeRow = dialog.locator("li").filter({ hasText: "Home" }).filter({ hasText: "rule 2" })
      await routeRow.waitFor()
      assert.match(await routeRow.innerText(), /Home · rule 2 \(Amsterdam\)/, "route blocker uses parenthetical server label instead of arrow")
      assert.equal(await routeRow.getByRole("combobox").innerText(), "Select new exit", "single-server route blocker asks for a new exit instead of prefilling the doomed server")
      assert.equal(await dialog.getByRole("button", { name: "Delete", exact: true }).isDisabled(), true, "Delete stays disabled until every blocker is repointed")
    } finally {
      await close()
    }
  })
})
