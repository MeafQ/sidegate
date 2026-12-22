// A subscription's URL replaced from its Settings: the daemon reads the new list before it stores it. A read that fails stands
// under the URL with the draft kept; a list that would take servers from what uses them names those uses, and Replace anyway sends
// the same reviewed body with its confirmation under a new key, never after an edit.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { server } from "./fake-daemon.mjs"
import { servePage, daemon, open, requests, toast, until } from "./page-harness.mjs"

servePage()

const TYPO = "https://aurora.exampel/sub?token=s3cret-typo"
const NEW = "https://aurora-next.example/sub?token=s3cret-next"

describe("a subscription's URL replaced", () => {
  const settingsDialog = (page) => page.getByRole("dialog", { name: "Settings" })
  const urlField = (page) => settingsDialog(page).getByLabel("URL", { exact: true })
  const save = (page, name = "Save") => settingsDialog(page).getByRole("button", { name, exact: true })
  const impact = (page) => settingsDialog(page).locator("[data-slot=replacement-impact]").filter({ hasText: "The new list drops servers" })
  /** EU is on Frankfurt, and the new URL lists Stockholm alone; `typo` is how the mistyped one reads. */
  const openAurora = async (typo = { failure: "http_404" }) => {
    daemon.changeSlot("eu", { exit: { kind: "server", server: "l-fra" } })
    daemon.set({ sourceReads: new Map([[TYPO, typo], [NEW, { servers: [server("l-sto", "Stockholm", "SE", 20)] }]]) })
    const opened = await open("sources/aurora")
    await opened.page.getByRole("button", { name: "Settings for Aurora" }).click()
    await urlField(opened.page).waitFor()
    return opened
  }
  const sent = () => requests("PUT", "api/sources/aurora").map((r) => ({ key: r.idempotencyKey, ifMatch: r.ifMatch, body: JSON.parse(r.body) }))
  const why = async (page) => {
    await until(async () => (await urlField(page).getAttribute("aria-invalid")) === "true", "the URL ringed")
    return page.locator(`[id="${await urlField(page).getAttribute("aria-describedby")}"]`).innerText()
  }
  /** Nothing the page draws outside the URL field holds a URL's token or the review's. */
  const leaksNothing = async (page) => {
    const words = await page.evaluate(() => document.body.innerText)
    for (const secret of ["s3cret", "review-"]) assert.ok(!words.includes(secret), `the page shows ${secret}`)
  }

  test("a fetch that fails stands under the URL, the draft kept; Save takes it again under a new key, and a corrected URL lands", async () => {
    const { page, close } = await openAurora()
    try {
      await urlField(page).fill(TYPO)
      await save(page).click()
      assert.equal(await why(page), "HTTP 404", "why it failed, under the URL")
      assert.equal(await urlField(page).inputValue(), TYPO, "the draft kept for correction")
      assert.equal(await toast(page, "").count(), 0, "no toast")
      await leaksNothing(page)

      assert.equal(await save(page).isEnabled(), true, "a failed fetch may take on a Save of the same URL")
      await save(page).click()
      await until(() => sent().length === 2, "the second Save")
      const [first, second] = sent()
      assert.notEqual(second.key, first.key, "a new key")
      assert.deepEqual(second.body, first.body, "the same body")
      await why(page)

      await urlField(page).fill(NEW)
      assert.equal(await urlField(page).getAttribute("aria-invalid"), null, "the edit drops the refusal")
      daemon.changeSlot("eu", { exit: { kind: "direct" } })
      await save(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(daemon.secrets("aurora").url, NEW, "the corrected URL stored")
      assert.equal(sent().length, 3, "one PUT per press")
      assert.ok(sent().every((s) => !("confirmReplacement" in s.body)), "nothing confirms what wasn't reviewed")
      await leaksNothing(page)
    } finally {
      await close()
    }
  })

  for (const [read, words] of [
    [{ failure: "no_usable_entries" }, "No usable servers"], [{ failure: "too_large" }, "Too large"],
    [{ failure: "too_many_entries" }, "Too many servers in this subscription"], [{ failure: "unknown_format" }, "Unknown format"],
  ]) {
    test(`a list that can't be taken says ${words} under the URL, Save held until the URL is edited`, async () => {
      const { page, close } = await openAurora(read)
      try {
        await urlField(page).fill(TYPO)
        await settingsDialog(page).getByRole("radiogroup", { name: "Refresh" }).getByRole("radio", { name: "12h", exact: true }).click()
        await save(page).click()
        assert.equal(await why(page), words, "under the URL though Refresh changed too")
        assert.equal(await save(page).isDisabled(), true, "Save waits for an edit")
        assert.equal(sent().length, 1)
        daemon.changeSlot("eu", { exit: { kind: "direct" } })
        await urlField(page).fill(NEW)
        await save(page).click()
        await settingsDialog(page).waitFor({ state: "detached" })
        assert.equal(daemon.secrets("aurora").url, NEW)
        assert.equal(daemon.source("aurora").origin.refreshEverySeconds, 43200, "what else the draft held saved with it")
      } finally {
        await close()
      }
    })
  }

  test("an ended subscription says so under the URL, and Save takes the same URL again once it is renewed", async () => {
    const { page, close } = await openAurora({ ended: true })
    try {
      await urlField(page).fill(TYPO)
      await save(page).click()
      assert.equal(await why(page), "Subscription has ended")
      assert.equal(await save(page).isEnabled(), true)
      daemon.changeSlot("eu", { exit: { kind: "direct" } })
      daemon.set({ sourceReads: new Map([[TYPO, { servers: [server("l-sto", "Stockholm", "SE", 20)] }]]) })
      await save(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(daemon.secrets("aurora").url, TYPO)
    } finally {
      await close()
    }
  })

  test("a replacement that would take servers in use names the uses; Replace anyway sends the reviewed body with its confirmation under a new key", async () => {
    const { page, close } = await openAurora()
    try {
      await urlField(page).fill(NEW)
      await save(page).click()
      await impact(page).waitFor()
      await impact(page).getByRole("link", { name: "EU", exact: true }).waitFor()
      assert.notEqual(daemon.secrets("aurora").url, NEW, "nothing stored before the confirmation")
      assert.equal(await toast(page, "").count(), 0, "no toast")
      await leaksNothing(page)

      await save(page, "Replace anyway").click()
      await settingsDialog(page).waitFor({ state: "detached" })
      const [asked, confirmed, ...more] = sent()
      assert.equal(more.length, 0, "one confirmed PUT")
      assert.notEqual(confirmed.key, asked.key, "under a new key")
      assert.equal(confirmed.ifMatch, asked.ifMatch, "over the revision reviewed")
      const { confirmReplacement, ...reviewed } = confirmed.body
      assert.match(confirmReplacement, /^review-/)
      assert.deepEqual(reviewed, asked.body, "the same body that was reviewed")
      assert.equal(daemon.secrets("aurora").url, NEW)
      assert.equal(daemon.catalogue().find((l) => l.id === "l-fra").presence, "missing", "EU's server left with the old list")
    } finally {
      await close()
    }
  })

  test("an expired review keeps the draft and offers a fresh Save without a confirmation", async () => {
    const { page, close } = await openAurora()
    try {
      await urlField(page).fill(NEW)
      await save(page).click()
      await impact(page).waitFor()
      daemon.set({ sourceReviews: new Map() })
      await save(page, "Replace anyway").click()
      await settingsDialog(page).getByText("Review expired. Save to recheck.").waitFor()
      assert.equal(await urlField(page).inputValue(), NEW)
      assert.notEqual(daemon.secrets("aurora").url, NEW)
      await save(page).click()
      await impact(page).waitFor()
      await save(page, "Replace anyway").click()
      await settingsDialog(page).waitFor({ state: "detached" })
      const tokens = sent().map(({ body }) => body.confirmReplacement)
      assert.deepEqual(tokens.map((token) => token !== undefined), [false, true, false, true])
      assert.notEqual(tokens[3], tokens[1], "the new review's own")
      assert.equal(daemon.secrets("aurora").url, NEW)
    } finally {
      await close()
    }
  })

  test("an edit after the impact drops its confirmation: the next Save is checked again with none", async () => {
    const { page, close } = await openAurora({ servers: [server("l-osl", "Oslo", "NO", 30)] })
    try {
      await urlField(page).fill(TYPO)
      await save(page).click()
      await save(page, "Replace anyway").waitFor()
      await urlField(page).fill(NEW)
      assert.equal(await impact(page).count(), 0, "the impact goes with the edit")
      daemon.changeSlot("eu", { exit: { kind: "direct" } })
      await save(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(sent().length, 2)
      assert.equal("confirmReplacement" in sent()[1].body, false, "no confirmation after an edit")
      assert.equal(sent()[1].body.origin.url, NEW)
    } finally {
      await close()
    }
  })
})
