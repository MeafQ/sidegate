// Rulesets end to end against the fake daemon: the table, its search and destination test, Add, a feed's Refresh and Settings,
// and each list's own page.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { homeLibrary, library, manualList } from "./fake-daemon.mjs"
import { servePage, daemon, open, requests, until } from "./page-harness.mjs"

servePage()

const seed = (extra = []) => {
  const home = homeLibrary()
  daemon.set(library([...home.lists.values(), ...extra], [...home.routes.values()]))
}
const table = (page) => page.locator("[data-slot=lists-table]")
const row = (page, id) => table(page).locator(`tr[data-list="${id}"]`)
const cell = (page, id, n) => row(page, id).locator("td").nth(n)
const shownIds = (page) => table(page).locator("tbody tr").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-list")))
const search = (page) => page.getByRole("searchbox", { name: "Search rulesets, tags, or test a domain or IP" }).or(page.getByRole("textbox", { name: "Search rulesets, tags, or test a domain or IP" }))
const bodyOf = (r) => JSON.parse(r.body)

describe("Rulesets", () => {
  test("the table names each list with its kind, what it holds, its trouble and the routes that use it", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "geosite").waitFor()
      assert.deepEqual(await shownIds(page), ["ads", "geoip", "geosite", "roscom", "streaming", "work"], "every list, by name")
      assert.equal(await cell(page, "geosite", 1).innerText(), "Feed · bundle")
      assert.match(await cell(page, "geosite", 3).innerText(), /Missing tag: anthropic-beta/)
      assert.equal(await cell(page, "geosite", 4).innerText(), "Home", "a route by its name alone")
      assert.match(await cell(page, "ads", 3).innerText(), /Timeout/)
      assert.equal(await cell(page, "work", 1).innerText(), "Manual")
      assert.match(await cell(page, "work", 4).innerText(), /^Home\s+Work$/)
      assert.match(await cell(page, "roscom", 2).innerText(), /Block, Proxy, Direct/)
      assert.deepEqual(await page.locator("[data-slot=lists-table] th").allInnerTexts(), ["Name", "Kind", "Entries", "Status", "Used by", "Actions"])
      await cell(page, "work", 4).getByRole("link", { name: "Work", exact: true }).click()
      await page.waitForURL(/\/routes\/work\?rule=/)
      await page.goBack()
      await row(page, "geosite").getByRole("link", { name: "geosite.dat" }).click()
      await page.waitForURL(/\/rulesets\/geosite$/)
    } finally {
      await close()
    }
  })

  test("Needs attention keeps the lists in trouble, and a text search filters by name, kind and tag", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      const attention = page.getByRole("button", { name: /^Needs attention \(2\)$/ })
      await attention.click()
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["ads", "geosite"]), "only the troubled lists")
      await attention.click()
      await search(page).fill("stream")
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["streaming"]), "Streaming by its name")
      await search(page).fill("profile")
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["roscom"]), "the profile by its kind")
      await search(page).fill("category-ads")
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["geosite"]), "a bundle by a tag it holds")
      await search(page).fill("nothing-here")
      await page.getByText("No match").waitFor()
    } finally {
      await close()
    }
  })

  test("a domain search tests it: the rows that hold it light up with their slices and what each route does, the rest dim", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "geosite").waitFor()
      await search(page).fill("youtube.com")
      await until(async () => (await row(page, "geosite").getAttribute("data-hit")) !== null, "geosite.dat lit")
      assert.ok(requests("POST", "api/match").some((r) => bodyOf(r).query === "youtube.com" && bodyOf(r).draft === undefined), "a test of what is saved")
      const slices = await cell(page, "geosite", 2).innerText()
      assert.match(slices, /youtube\s*· 412/)
      assert.match(slices, /of 5 tags have it/)
      const used = cell(page, "geosite", 4)
      assert.equal((await used.innerText()).trim(), "Home", "the route by its name alone, no Exit and no protocol")
      const home = used.getByRole("link", { name: "Home" })
      assert.notEqual(await home.getAttribute("data-wins"), null, "its winning rule takes the destination through the list")
      assert.equal(await home.locator("svg, .rounded-full").count(), 0, "no check or dot, its name alone")
      assert.ok((await row(page, "geosite").getAttribute("class")).includes("data-[hit]:border-brand"), "the row edged in the brand's ink")
      assert.doesNotMatch(await row(page, "geosite").getAttribute("class"), /inset_2px/, "no bar beside it")
      assert.ok((await page.locator("[data-slot=matched-slice][data-wins]").first().getAttribute("class")).includes("border-brand"), "the winning slice in the brand's edge")
      assert.match(await home.getAttribute("href"), /\/routes\/home\?rule=h1$/, "it opens the route at the rule that wins")
      assert.notEqual(await row(page, "work").getAttribute("data-dim"), null, "a list without it dims")
      assert.equal(await page.getByRole("alert").count(), 0, "no verdict drawn under the search")
      await search(page).fill("10.0.0.1")
      await page.getByRole("status").filter({ hasText: /Private IPs/ }).waitFor()
      assert.equal(await row(page, "geosite").getAttribute("data-hit"), null, "no answer stands for a refused destination")
    } finally {
      await close()
    }
  })

  test("Add takes pasted entries as a list of its own, and opens it", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await page.getByRole("button", { name: "Add ruleset", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Add ruleset" })
      await dialog.getByLabel("URL or entries").fill("a.example\nb.example")
      await dialog.getByText("Pasted · 2 entries").waitFor()
      assert.equal(await dialog.getByLabel("Name").inputValue(), "a.example +1", "named by its first entry until named")
      await dialog.getByLabel("Name").fill("Mine")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await page.waitForURL(/\/rulesets\/[^/]+$/)
      const put = requests("PUT", "api/lists").at(-1)
      assert.deepEqual(bodyOf(put), { kind: "manual", name: "Mine", text: "a.example\nb.example" })
      assert.equal(put.ifNoneMatch, "*")
      await page.getByRole("button", { name: "Rename Mine" }).waitFor()
    } finally {
      await close()
    }
  })

  test("Add reads a URL first and says what it holds, then adds one feed of it; a URL a feed reads already opens that feed", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await page.getByRole("button", { name: "Add ruleset", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Add ruleset" })
      await dialog.getByLabel("URL or entries").fill("https://cdn.example/rules/geosite.dat")
      await dialog.getByText("Already added as geosite.dat").waitFor()
      await dialog.getByLabel("URL or entries").fill("https://lists.example/more-ads.txt")
      await dialog.getByText(/^Single list · /).waitFor()
      assert.ok(requests("POST", "api/lists/inspect").length >= 2, "each URL read")
      assert.equal(await dialog.getByLabel("Name").inputValue(), "more-ads.txt")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await page.waitForURL(/\/rulesets\/[^/]+$/)
      const body = bodyOf(requests("PUT", "api/lists").at(-1))
      assert.equal(body.kind, "feed")
      assert.equal(body.url, "https://lists.example/more-ads.txt")
      assert.equal(body.name, "more-ads.txt")
    } finally {
      await close()
    }
  })

  test("a feed's Refresh in its row reads it now", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "ads").getByRole("button", { name: "Refresh Ad feed" }).click()
      await until(() => requests("POST", "api/lists/ads/refresh").length === 1, "a refresh of the feed")
    } finally {
      await close()
    }
  })

  test("with no list, the page says so and offers Add", async () => {
    const { page, close } = await open("rulesets")
    try {
      await page.getByText("No rulesets").waitFor()
      await page.getByRole("button", { name: "Add ruleset" }).click()
      await page.getByRole("dialog", { name: "Add ruleset" }).waitFor()
    } finally {
      await close()
    }
  })

  test("below 40rem each list is a card of the same cells, and nothing scrolls sideways", async () => {
    seed()
    const { page, close } = await open("rulesets", { width: 390, height: 844, touch: true })
    try {
      const cards = page.locator("[data-slot=lists-cards] li")
      await cards.first().waitFor()
      assert.equal(await cards.count(), 6)
      assert.equal(await table(page).isVisible(), false)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    } finally {
      await close()
    }
  })
})

describe("a list's own page", () => {
  test("a bundle lists its tags, missing ones first, each with the rules that use it, and its search narrows them", async () => {
    seed()
    const { page, close } = await open("rulesets/geosite")
    try {
      const rows = page.locator("tr[data-tag]")
      await rows.first().waitFor()
      assert.equal(await rows.first().getAttribute("data-tag"), "anthropic-beta")
      assert.match(await rows.first().innerText(), /Missing/)
      assert.match(await page.locator('tr[data-tag="youtube"]').innerText(), /412\s+Home\b/)
      assert.doesNotMatch(await page.locator('tr[data-tag="youtube"]').innerText(), /rule \d/, "a route by its name alone")
      await page.getByText("5 tags · 1 missing", { exact: true }).waitFor()
      await page.getByRole("searchbox", { name: "Search tags" }).or(page.getByRole("textbox", { name: "Search tags" })).fill("net")
      await until(async () => (await rows.count()) === 1, "netflix alone")
      const banner = page.locator("[data-slot=trouble]")
      assert.match(await banner.innerText(), /Missing tag: anthropic-beta/)
      assert.match(await banner.innerText(), /Used by Home\b/)
      assert.doesNotMatch(await banner.innerText(), /rule \d/)
      await banner.getByRole("link", { name: /Open Home/ }).click()
      await page.waitForURL(/\/routes\/home\?rule=/)
      const linked = page.getByRole("listitem", { name: "Rule 5", exact: true })
      await until(() => linked.evaluate((el) => { const at = el.getBoundingClientRect(); return at.top >= 0 && at.bottom <= innerHeight }), "the rule it uses scrolled to")
      assert.equal(await page.evaluate(() => document.activeElement?.matches("[data-add-rule]") ?? false), false, "and the keys left where the shell put them")
    } finally {
      await close()
    }
  })

  test("a profile lists its actions and cells, and makes a route of itself", async () => {
    seed()
    const { page, close } = await open("rulesets/roscom")
    try {
      await page.locator('tr[data-slice="proxy"]').waitFor()
      for (const slice of ["block", "proxy", "direct", "proxy:domains", "direct:ips"]) assert.equal(await page.locator(`tr[data-slice="${slice}"]`).count(), 1, slice)
      assert.match(await page.locator('tr[data-slice="proxy"]').innerText(), /1,906/)
      await page.getByRole("button", { name: "Create route from profile" }).click()
      await page.waitForURL(/\/route\/new\?fromProfile=roscom$/)
    } finally {
      await close()
    }
  })

  test("pasted text shows its entries and edits them whole in a dialog", async () => {
    seed()
    const { page, close } = await open("rulesets/work")
    try {
      await page.locator("[data-slot=entries-preview]").getByText(/slack\.com/).waitFor()
      await page.getByRole("button", { name: "Edit entries", exact: true }).first().click()
      const dialog = page.getByRole("dialog", { name: "Edit entries" })
      const field = dialog.getByLabel("Entries")
      await until(async () => (await field.inputValue()).includes("slack.com"), "the stored text")
      await field.fill("slack.com\nzoom.us\n")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/lists/work").length === 1, "a save")
      const put = requests("PUT", "api/lists/work")[0]
      assert.deepEqual(bodyOf(put), { kind: "manual", name: "Work tools", text: "slack.com\nzoom.us\n" })
      assert.match(put.ifMatch ?? "", /^"\d+"$/)
      await dialog.waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("a failing feed says why with Retry now, and its Settings save a schedule alone, the URL kept unseen", async () => {
    seed()
    const { page, close } = await open("rulesets/ads")
    try {
      const banner = page.locator("[data-slot=trouble]")
      await banner.getByText(/Refresh failing: Timeout/).waitFor()
      await banner.getByRole("button", { name: "Retry now" }).click()
      await until(() => requests("POST", "api/lists/ads/refresh").length === 1, "a refresh")
      await page.locator("[data-slot=source-card]").getByRole("button", { name: "Settings" }).click()
      const dialog = page.getByRole("dialog", { name: "Settings" })
      await dialog.getByRole("radio", { name: "Off" }).click()
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/lists/ads").length === 1, "a save")
      const body = bodyOf(requests("PUT", "api/lists/ads")[0])
      assert.equal(body.kind, "feed")
      assert.equal(body.paused, true)
      assert.equal("url" in body, false, "the URL left out, kept as stored")
    } finally {
      await close()
    }
  })

  test("a rename saves at once, the list's text kept", async () => {
    seed()
    const { page, close } = await open("rulesets/streaming")
    try {
      await page.getByRole("button", { name: "Rename Streaming" }).click()
      const field = page.getByRole("textbox", { name: "Name of Streaming" })
      await field.fill("Video")
      await field.press("Enter")
      await until(() => requests("PUT", "api/lists/streaming").length === 1, "a rename")
      assert.deepEqual(bodyOf(requests("PUT", "api/lists/streaming")[0]), { kind: "manual", name: "Video" })
      await page.getByRole("button", { name: "Rename Video" }).waitFor()
    } finally {
      await close()
    }
  })

  test("Delete of a list rules use first fixes those rules; one no rule uses goes, back to Rulesets", async () => {
    seed([manualList("spare", "Spare")])
    const { page, close } = await open("rulesets/work")
    try {
      await page.getByRole("button", { name: "Delete Work tools" }).click()
      const dialog = page.getByRole("alertdialog")
      await dialog.getByText(/Home/).first().waitFor()
      assert.equal(requests("DELETE", "api/lists/work").length, 0, "nothing deleted while rules use it")
      await dialog.press("Escape")
    } finally {
      await close()
    }
    const spare = await open("rulesets/spare")
    try {
      await spare.page.getByRole("button", { name: "Delete Spare" }).click()
      const confirm = spare.page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true })
      await until(() => confirm.isEnabled(), "Delete enables")
      await confirm.click()
      await until(() => requests("DELETE", "api/lists/spare").length === 1, "the delete")
      await spare.page.waitForURL(/\/rulesets$/)
    } finally {
      await spare.close()
    }
  })
})
