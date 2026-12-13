// A subscription's URL replaced from its Settings: the daemon checks the new list before it stores it. A check that fails stands
// under the URL with the draft kept; a list that would take servers from what uses them names those uses, and Replace anyway sends
// the same reviewed body with its confirmation under a new key, never after an edit.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { servePage, daemon, open, toast, until } from "./page-harness.mjs"

servePage()

const TYPO = "https://aurora.exampel/sub?token=s3cret-typo"
const NEW = "https://aurora-next.example/sub?token=s3cret-next"
const TOKEN = "review-7f3a"

describe("a subscription's URL replaced", () => {
  const settingsDialog = (page) => page.getByRole("dialog", { name: "Settings" })
  const urlField = (page) => settingsDialog(page).getByLabel("URL", { exact: true })
  const save = (page, name = "Save") => settingsDialog(page).getByRole("button", { name, exact: true })
  const openAurora = async (page) => {
    await page.getByRole("button", { name: "Settings for Aurora" }).click()
    await urlField(page).waitFor()
  }
  const revision = async () => (await (await fetch(daemon.url + "api/state")).json()).revision
  /** The daemon's refusal of a Save, at the view's revision now so it is drawn at once. */
  const refusal = async (status, body) => ({ status, contentType: "application/json", headers: { "Sidegate-Revision": String(await revision()) }, body: JSON.stringify(body) })
  /** Every PUT of Aurora: `answer` gives a response to fulfil, or null to pass it on to the daemon without the confirmation. */
  const sourcePuts = async (page, answer) => {
    const sent = []
    await page.route("**/api/sources/aurora", async (r) => {
      if (r.request().method() !== "PUT") return r.continue()
      const headers = r.request().headers()
      const body = JSON.parse(r.request().postData())
      sent.push({ key: headers["idempotency-key"], ifMatch: headers["if-match"], body })
      const how = await answer(body, sent.length)
      if (how) return r.fulfill(how)
      const { confirmReplacement: _, ...stored } = body
      return r.continue({ postData: JSON.stringify(stored) })
    })
    return sent
  }
  /** Nothing the page draws outside the URL field holds a URL's token or the review's. */
  const leaksNothing = async (page) => {
    const words = await page.evaluate(() => document.body.innerText)
    for (const secret of ["s3cret", TOKEN]) assert.ok(!words.includes(secret), `the page shows ${secret}`)
  }

  test("a fetch that fails stands under the URL, the draft kept; Save takes it again under a new key, and a corrected URL lands", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      const sent = await sourcePuts(page, async (body) => (body.origin.url === TYPO
        ? refusal(422, { kind: "validation", reason: "fetchFailed", message: "The subscription could not be fetched.", detail: "HTTP 404" }) : null))
      await urlField(page).fill(TYPO)
      await save(page).click()
      await until(async () => (await urlField(page).getAttribute("aria-invalid")) === "true", "the URL ringed")
      const error = page.locator(`[id="${await urlField(page).getAttribute("aria-describedby")}"]`)
      assert.equal(await error.innerText(), "HTTP 404", "the daemon's safe detail under the URL")
      assert.equal(await urlField(page).inputValue(), TYPO, "the draft kept for correction")
      assert.equal(await toast(page, "").count(), 0, "no toast")
      await leaksNothing(page)

      assert.equal(await save(page).isEnabled(), true, "a failed fetch may take on a Save of the same URL")
      await save(page).click()
      await until(() => sent.length === 2, "the second Save")
      assert.notEqual(sent[1].key, sent[0].key, "a new key")
      assert.deepEqual(sent[1].body, sent[0].body, "the same body")
      await until(async () => (await urlField(page).getAttribute("aria-invalid")) === "true", "refused again")

      await urlField(page).fill(NEW)
      assert.equal(await urlField(page).getAttribute("aria-invalid"), null, "the edit drops the refusal")
      await save(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(daemon.secrets("aurora").url, NEW, "the corrected URL stored")
      assert.equal(sent.length, 3, "one PUT per press")
      assert.ok(sent.every((s) => !("confirmReplacement" in s.body)), "nothing confirms what wasn't reviewed")
      await leaksNothing(page)
    } finally {
      await close()
    }
  })

  test("a list with no usable entries stands under the URL, Save held until the URL is edited", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      const sent = await sourcePuts(page, async (body) => (body.origin.url === TYPO
        ? refusal(422, { kind: "validation", reason: "noUsableServers", message: "The subscription lists no usable server." }) : null))
      await urlField(page).fill(TYPO)
      await settingsDialog(page).getByRole("radiogroup", { name: "Refresh" }).getByRole("radio", { name: "12h", exact: true }).click()
      await save(page).click()
      await until(async () => (await urlField(page).getAttribute("aria-invalid")) === "true", "the URL ringed though Refresh changed too")
      assert.equal(await page.locator(`[id="${await urlField(page).getAttribute("aria-describedby")}"]`).innerText(), "No usable servers")
      assert.equal(await save(page).isDisabled(), true, "Save waits for an edit")
      assert.equal(sent.length, 1)
      await urlField(page).fill(NEW)
      await save(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(daemon.secrets("aurora").url, NEW)
      assert.equal(daemon.source("aurora").origin.refreshEverySeconds, 43200, "what else the draft held saved with it")
    } finally {
      await close()
    }
  })

  test("a replacement that would take servers in use names the uses; Replace anyway sends the reviewed body with its confirmation under a new key", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      const sent = await sourcePuts(page, async (body) => (body.confirmReplacement === undefined
        ? refusal(409, { kind: "conflict", reason: "replacementImpact", message: "The new list removes servers in use.", confirmation: TOKEN, usedBy: [{ kind: "slot", slot: "eu" }] }) : null))
      await urlField(page).fill(NEW)
      await save(page).click()
      const impact = settingsDialog(page).locator("[data-slot=replacement-impact]").filter({ hasText: "The new list drops servers" })
      await impact.waitFor()
      await impact.getByRole("link", { name: daemon.slot("eu").name }).waitFor()
      assert.equal(daemon.secrets("aurora").url === NEW, false, "nothing stored before the confirmation")
      assert.equal(await toast(page, "").count(), 0, "no toast")
      await leaksNothing(page)

      await save(page, "Replace anyway").click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(sent.length, 2, "one confirmed PUT")
      assert.notEqual(sent[1].key, sent[0].key, "under a new key")
      assert.equal(sent[1].ifMatch, sent[0].ifMatch, "over the revision reviewed")
      const { confirmReplacement, ...reviewed } = sent[1].body
      assert.equal(confirmReplacement, TOKEN)
      assert.deepEqual(reviewed, sent[0].body, "the same body that was reviewed")
      assert.equal(daemon.secrets("aurora").url, NEW)
    } finally {
      await close()
    }
  })

  test("an expired review keeps the draft and offers a fresh Save without a confirmation", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      const sent = await sourcePuts(page, async (_, n) => {
        if (n === 1) return refusal(409, { kind: "conflict", reason: "replacementImpact", message: "Review the impact.", confirmation: TOKEN, usedBy: [{ kind: "slot", slot: "eu" }] })
        if (n === 2) return refusal(409, { kind: "conflict", reason: "reviewExpired", message: "Review expired." })
        return null
      })
      await urlField(page).fill(NEW)
      await save(page).click()
      await save(page, "Replace anyway").click()
      await settingsDialog(page).getByText("Review expired. Save to recheck.").waitFor()
      assert.equal(await urlField(page).inputValue(), NEW)
      assert.notEqual(daemon.secrets("aurora").url, NEW)
      await save(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.deepEqual(sent.map(({ body }) => body.confirmReplacement), [undefined, TOKEN, undefined])
      assert.equal(daemon.secrets("aurora").url, NEW)
    } finally {
      await close()
    }
  })

  test("an edit after the impact drops its confirmation: the next Save is checked again with none", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await openAurora(page)
      const sent = await sourcePuts(page, async (body, n) => (n === 1
        ? refusal(409, { kind: "conflict", reason: "replacementImpact", message: "The new list removes servers in use.", confirmation: TOKEN, usedBy: [{ kind: "slot", slot: "eu" }] }) : null))
      await urlField(page).fill(TYPO)
      await save(page).click()
      await save(page, "Replace anyway").waitFor()
      await urlField(page).fill(NEW)
      assert.equal(await settingsDialog(page).locator("[data-slot=replacement-impact]").count(), 0, "the impact goes with the edit")
      await save(page).click()
      await settingsDialog(page).waitFor({ state: "detached" })
      assert.equal(sent.length, 2)
      assert.equal("confirmReplacement" in sent[1].body, false, "no confirmation after an edit")
      assert.equal(sent[1].body.origin.url, NEW)
    } finally {
      await close()
    }
  })
})
