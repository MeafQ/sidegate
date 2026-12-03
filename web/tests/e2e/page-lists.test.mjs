// Rulesets end to end against the fake daemon: the table, its search and destination test, Add, a feed's Refresh, Edit and Settings,
// Delete, and a bundle's or a profile's contents in the Sheet on the right.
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
const tagSearch = (sheet) => sheet.getByRole("searchbox", { name: "Search tags" }).or(sheet.getByRole("textbox", { name: "Search tags" }))
const sheetOf = (page) => page.locator("[data-slot=list-sheet]")
const bodyOf = (r) => JSON.parse(r.body)
/** A row's own action, its icon button. */
const press = (scope, name, item) => scope.getByRole("button", { name: { Edit: `Edit ${name}`, Settings: `Settings for ${name}`, Delete: `Delete ${name}` }[item], exact: true }).click()
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
const focused = (locator) => locator.evaluate((el) => el === document.activeElement)
/** The test's verdict, and whether it stands over the rows, the table or the cards, whichever is drawn. */
const verdictOver = (page) => page.evaluate(() => {
  const note = document.querySelector("[data-slot=test-note]")
  const rows = [...document.querySelectorAll("[data-slot=lists-table], [data-slot=lists-cards]")].find((el) => el.getBoundingClientRect().height > 0)
  if (!note || !rows) return null
  return { words: note.textContent, above: note.getBoundingClientRect().bottom <= rows.getBoundingClientRect().top && !!(note.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING) }
})

describe("Rulesets", () => {
  test("the table names each list with its kind, its trouble and the routes that use it, in three columns of one height", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "geosite").waitFor()
      assert.deepEqual(await shownIds(page), ["ads", "geoip", "geosite", "roscom", "streaming", "work"], "every list, by name")
      assert.deepEqual(await page.locator("[data-slot=lists-table] th").evaluateAll((ths) => ths.map((th) => th.textContent)), ["Name", "Used by", "Actions"])
      assert.equal(await page.locator("[data-slot=lists-table] th:last-child .sr-only").count(), 1, "Actions is heard, not shown")
      assert.equal(await cell(page, "geosite", 0).locator(".sr-only").textContent(), "Feed · bundle", "a kind is heard beside its icon")
      assert.equal(await cell(page, "work", 0).locator(".sr-only").textContent(), "Manual")
      assert.equal(await cell(page, "geosite", 0).locator("[data-slot=row-trouble]").innerText(), "Missing tag: anthropic-beta", "a trouble under its Name")
      assert.equal(await cell(page, "ads", 0).locator("[data-slot=row-trouble]").innerText(), "Timeout")
      assert.equal(await cell(page, "streaming", 0).locator("[data-slot=row-trouble]").count(), 0, "a sound list says nothing under its Name")
      assert.equal(await cell(page, "geosite", 1).innerText(), "Home", "a route by its name alone")
      assert.match(await cell(page, "work", 1).innerText(), /^Home\s+Work$/)
      /* A feed's age is its Refresh; a pasted list's is quiet words; each row's own actions are icon buttons, Delete last. */
      assert.equal(await row(page, "geoip").getByRole("button", { name: "Refresh geoip.dat" }).innerText(), "2h ago")
      assert.match(await cell(page, "work", 2).innerText(), /^Edited .+ ago$/)
      const labels = (id) => cell(page, id, 2).getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label")))
      assert.deepEqual(await labels("roscom"), ["Refresh RoscomVPN", "Create route from RoscomVPN", "Settings for RoscomVPN", "Delete RoscomVPN"])
      assert.deepEqual(await labels("work"), ["Edit Work tools", "Delete Work tools"])
      const oneLine = await table(page).locator("tbody td:last-child > span").evaluateAll((cs) => cs.map((c) => Math.round(c.getBoundingClientRect().height)))
      assert.equal(Math.max(...oneLine) <= 40, true, `every row's actions on one line: ${oneLine}`)
      /* Delete lines up down the rows. */
      const deletes = await table(page).getByRole("button", { name: /^Delete / }).evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().right)))
      assert.equal(new Set(deletes).size, 1, `every Delete at one edge: ${deletes}`)
      for (const id of ["ads", "work", "streaming"]) {
        assert.equal(await cell(page, id, 0).getByRole("link").count(), 0, `${id}: a flat list's name is no link`)
        assert.equal(await cell(page, id, 0).locator("[data-inspect]").count(), 0, `${id}: and holds no chip`)
      }
      assert.equal(await cell(page, "geosite", 0).getByRole("button", { name: "Inspect geosite.dat (5 tags)" }).count(), 1)
      assert.equal(await cell(page, "roscom", 0).getByRole("button", { name: "Inspect RoscomVPN (4 cells)" }).count(), 1)
      /* A row's one-line and two-line cells alike: only a second route under Used by makes one taller. */
      const heights = await table(page).locator("tbody tr").evaluateAll((rows) => rows.filter((r) => r.querySelectorAll("td:nth-child(2) a").length <= 1).map((r) => Math.round(r.getBoundingClientRect().height)))
      assert.equal(new Set(heights).size, 1, `every row of one route the same height at rest: ${heights}`)
      await cell(page, "work", 1).getByRole("link", { name: "Work", exact: true }).click()
      await page.waitForURL(/\/routes\/work\?rule=/)
      await page.goBack()
      await row(page, "roscom").getByRole("button", { name: "Create route from RoscomVPN" }).click()
      await page.waitForURL(/\/route\/new\?fromProfile=roscom$/)
    } finally {
      await close()
    }
  })

  test("Needs attention keeps the lists in trouble, and a text search filters by name, kind and tag, a tag it found under the Name", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      const attention = page.getByRole("button", { name: /^Needs attention \(2\)$/ })
      await attention.click()
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["ads", "geosite"]), "only the troubled lists")
      await attention.click()
      await search(page).fill("stream")
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["streaming"]), "Streaming by its name")
      assert.equal(await row(page, "streaming").locator("[data-slot=found]").count(), 0, "its own name found it, so no slice stands under it")
      await search(page).fill("profile")
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["roscom"]), "the profile by its kind")
      await search(page).fill("category-ads")
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["geosite"]), "a bundle by a tag it holds")
      assert.match(await cell(page, "geosite", 0).locator("[data-slot=found]").innerText(), /category-ads-all/, "the tag under its Name")
      await cell(page, "geosite", 0).getByRole("button", { name: /^Inspect geosite\.dat/ }).click()
      const sheet = sheetOf(page)
      await sheet.locator("tr[data-tag]").first().waitFor()
      assert.equal(await tagSearch(sheet).inputValue(), "category-ads", "the Sheet opens on the search that found it")
      await until(async () => (await sheet.locator("tr[data-tag]").count()) === 1, "that tag alone")
      await tagSearch(sheet).fill("")
      await until(async () => (await sheet.locator("tr[data-tag]").count()) === 6, "cleared, every tag")
      await page.keyboard.press("Escape")
      await sheet.waitFor({ state: "detached" })
      await search(page).fill("nothing-here")
      await page.getByText("No match").waitFor()
    } finally {
      await close()
    }
  })

  test("a domain search tests it: the rows that hold it light up, their slices under the Name and what each route does, the rest dim", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "geosite").waitFor()
      await search(page).fill("youtube.com")
      await until(async () => (await row(page, "geosite").getAttribute("data-hit")) !== null, "geosite.dat lit")
      assert.ok(requests("POST", "api/match").some((r) => bodyOf(r).query === "youtube.com" && bodyOf(r).draft === undefined), "a test of what is saved")
      const slices = await cell(page, "geosite", 0).locator("[data-slot=found]").innerText()
      assert.match(slices, /youtube\s*· 412/)
      assert.match(slices, /of 5 tags have it/)
      const used = cell(page, "geosite", 1)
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
      const ids = await shownIds(page)
      const lit = await table(page).locator("tbody tr").evaluateAll((rows) => rows.map((r) => r.hasAttribute("data-hit")))
      assert.equal(ids[0], "geosite", "the list a winning rule takes it through leads")
      assert.equal(lit.indexOf(false), lit.filter(Boolean).length, `the lit rows before the dim ones: ${ids}`)
      const verdict = await verdictOver(page)
      const held = lit.filter(Boolean).length
      assert.equal(verdict?.words, `${held} ${held === 1 ? "ruleset matches" : "rulesets match"} youtube.com`)
      assert.equal(verdict.above, true, "the verdict over the table")

      await cell(page, "geosite", 0).getByRole("button", { name: /^Inspect geosite\.dat/ }).click()
      const sheet = sheetOf(page)
      await sheet.locator("tr[data-tag]").first().waitFor()
      const first = sheet.locator("tr[data-tag]").first()
      assert.equal(await first.getAttribute("data-tag"), "youtube", "the tag a winning rule takes it through pinned first")
      assert.notEqual(await first.getAttribute("data-hit"), null, "and tinted")
      const order = await sheet.locator("tr[data-tag]").evaluateAll((rows) => rows.map((r) => [r.getAttribute("data-tag"), r.hasAttribute("data-hit")]))
      assert.deepEqual(order.slice(0, 3), [["youtube", true], ["google", true], ["anthropic-beta", false]], "then the other tag that holds it, then the missing one")
      assert.equal(await tagSearch(sheet).inputValue(), "", "a destination never fills the tag search")
      assert.equal(await sheet.locator("[data-slot=sheet-test-note]").innerText(), "Pinned matches for youtube.com", "the tint captioned")
      await page.keyboard.press("Escape")
      await sheet.waitFor({ state: "detached" })

      await search(page).fill("8.8.8.8")
      await until(async () => (await verdictOver(page))?.words === "No ruleset matches 8.8.8.8", "no list holds it, said over the rows")
      assert.equal((await verdictOver(page)).above, true)
      assert.equal(await table(page).locator("tbody tr[data-hit]").count(), 0)

      await search(page).fill("10.0.0.1")
      await page.getByRole("status").filter({ hasText: /Private IPs/ }).waitFor()
      assert.equal(await row(page, "geosite").getAttribute("data-hit"), null, "no answer stands for a refused destination")
    } finally {
      await close()
    }
  })

  test("a bundle's Sheet lists its tags, missing ones first, each with the rules that use it; its search narrows them, its trouble opens the route", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      const chip = cell(page, "geosite", 0).locator("[data-inspect=geosite]")
      await chip.click()
      const sheet = sheetOf(page)
      await page.getByRole("dialog", { name: "geosite.dat" }).waitFor()
      assert.equal(await chip.getAttribute("aria-expanded"), "true")
      assert.match(await sheet.locator("[data-slot=sheet-description]").innerText(), /^Feed · bundle · 5 tags · Refreshed 2h ago$/)
      const rows = sheet.locator("tr[data-tag]")
      await rows.first().waitFor()
      assert.equal(await rows.first().getAttribute("data-tag"), "anthropic-beta")
      assert.match(await rows.first().innerText(), /Missing/)
      assert.match(await sheet.locator('tr[data-tag="youtube"]').innerText(), /412\s+Home\b/)
      await sheet.getByText("5 tags · 1 missing", { exact: true }).waitFor()
      await tagSearch(sheet).fill("net")
      await until(async () => (await rows.count()) === 1, "netflix alone")
      const banner = sheet.locator("[data-slot=trouble]")
      assert.match(await banner.innerText(), /Missing tag: anthropic-beta/)
      assert.match(await banner.innerText(), /Used by Home\b/)
      await banner.getByRole("link", { name: /Open Home/ }).click()
      await page.waitForURL(/\/routes\/home\?rule=h5$/)
      await sheet.waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("a feed's Refresh reads it now, from its row and from its Sheet", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "ads").getByRole("button", { name: "Refresh Ad feed" }).click()
      await until(() => requests("POST", "api/lists/ads/refresh").length === 1, "a refresh of the feed")
      await cell(page, "geoip", 0).getByRole("button", { name: /^Inspect geoip\.dat/ }).click()
      await sheetOf(page).getByRole("button", { name: "Refresh", exact: true }).click()
      await until(() => requests("POST", "api/lists/geoip/refresh").length === 1, "a refresh from the Sheet")
    } finally {
      await close()
    }
  })

  test("Add takes pasted entries as a list of its own, and stays on Rulesets", async () => {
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
      await dialog.waitFor({ state: "detached" })
      const put = requests("PUT", "api/lists").at(-1)
      assert.deepEqual(bodyOf(put), { kind: "manual", name: "Mine", text: "a.example\nb.example" })
      assert.equal(put.ifNoneMatch, "*")
      await table(page).locator("tbody tr").filter({ hasText: "Mine" }).waitFor()
      assert.match(page.url(), /\/rulesets$/, "no page of its own")
      assert.equal(await sheetOf(page).count(), 0, "a flat list opens no Sheet")
    } finally {
      await close()
    }
  })

  test("Add reads a URL first and says what it holds; a bundle added opens in its Sheet; a URL a feed reads already opens that feed", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await page.getByRole("button", { name: "Add ruleset", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Add ruleset" })
      await dialog.getByLabel("URL or entries").fill("https://cdn.example/rules/geosite.dat")
      await dialog.getByText("Already added as geosite.dat").waitFor()
      await dialog.getByRole("button", { name: "Open geosite.dat" }).click()
      await page.getByRole("dialog", { name: "geosite.dat" }).waitFor()
      await page.keyboard.press("Escape")
      await sheetOf(page).waitFor({ state: "detached" })

      await page.getByRole("button", { name: "Add ruleset", exact: true }).click()
      await dialog.getByLabel("URL or entries").fill("https://lists.example/more-ads.txt")
      await dialog.getByText(/^Single list · /).waitFor()
      assert.equal(await dialog.getByLabel("Name").inputValue(), "more-ads.txt")
      await dialog.getByLabel("URL or entries").fill("https://mirror.example/geo/geoip.dat")
      await dialog.getByText(/bundle · /).waitFor()
      await dialog.getByLabel("Name").fill("Mirror geoip")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await page.getByRole("dialog", { name: "Mirror geoip" }).waitFor()
      assert.match(page.url(), /\/rulesets$/)
      const body = bodyOf(requests("PUT", "api/lists").at(-1))
      assert.deepEqual([body.kind, body.url, body.name], ["feed", "https://mirror.example/geo/geoip.dat", "Mirror geoip"])
      assert.ok(requests("POST", "api/lists/inspect").length >= 3, "each URL read")
      await page.keyboard.press("Escape")

      await page.getByRole("button", { name: "Add ruleset", exact: true }).click()
      await dialog.getByLabel("URL or entries").fill("https://raw.githubusercontent.com/org/lists/main/ads.txt")
      await dialog.getByText("Already added as Ad feed").waitFor()
      await dialog.getByRole("button", { name: "Open Ad feed" }).click()
      await page.getByRole("dialog", { name: "Settings" }).waitFor()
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

  test("below 40rem each list is a card of its Name, Used by and a bar of its actions, a Sheet takes the full width, and nothing scrolls sideways", async () => {
    seed()
    const { page, close } = await open("rulesets", { width: 390, height: 844, touch: true })
    try {
      const cards = page.locator("[data-slot=lists-cards] li")
      await cards.first().waitFor()
      assert.equal(await cards.count(), 6)
      assert.equal(await table(page).isVisible(), false)
      const work = cards.filter({ hasText: "Work tools" })
      assert.deepEqual(await work.locator(".grid > :first-child").allInnerTexts(), ["Used by"])
      const bar = work.locator(".border-t")
      assert.match(await bar.innerText(), /Edited .+ ago/)
      assert.deepEqual(await bar.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label"))), ["Edit Work tools", "Delete Work tools"])
      const roscomBar = page.locator('[data-slot=lists-cards] li[data-list="roscom"] .border-t')
      assert.deepEqual(await roscomBar.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label"))), ["Refresh RoscomVPN", "Create route from RoscomVPN", "Settings for RoscomVPN", "Delete RoscomVPN"])
      assert.equal(await noSideScroll(page), true)
      await page.locator('[data-slot=lists-cards] li[data-list="roscom"]').getByRole("button", { name: /^Inspect RoscomVPN/ }).click()
      const sheet = sheetOf(page)
      await sheet.locator('[data-slice="proxy"]').waitFor()
      const box = await sheet.boundingBox()
      assert.equal(Math.round(box.width), 390, "the full width")
      assert.equal(await sheet.evaluate((el) => [...el.querySelectorAll("*")].every((c) => c.scrollWidth <= c.clientWidth + 1 || getComputedStyle(c).overflowX !== "visible" || c.getBoundingClientRect().right <= el.getBoundingClientRect().right + 0.5)), true, "nothing past its edge")
      const collide = await sheet.locator("[data-slice*=':']").evaluateAll((cells) => cells.some((c) => {
        const [name, count] = [c.querySelector(".font-mono"), c.querySelector(".tabular-nums")]
        const [a, b] = [name.getBoundingClientRect(), count.getBoundingClientRect()]
        return a.right > b.left + 0.5 && a.bottom > b.top + 0.5 && b.bottom > a.top + 0.5
      }))
      assert.equal(collide, false, "no cell's name runs into its count")
    } finally {
      await close()
    }
  })
})

describe("a profile's Sheet", () => {
  test("it lists its actions, each with its cells and their counts in their units, and makes a route of itself", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await cell(page, "roscom", 0).getByRole("button", { name: /^Inspect RoscomVPN/ }).click()
      const sheet = sheetOf(page)
      await sheet.locator('[data-slice="proxy"]').waitFor()
      for (const slice of ["block", "proxy", "direct", "block:domains", "proxy:domains", "direct:domains", "direct:ips"]) assert.equal(await sheet.locator(`[data-slice="${slice}"]`).count(), 1, slice)
      assert.match(await sheet.locator('[data-slice="block:domains"]').innerText(), /block:domains\s+743 domains/)
      assert.match(await sheet.locator('[data-slice="direct:ips"]').innerText(), /36,912 IPs/)
      assert.match(await sheet.locator('[data-slice="block"]').locator("> div").first().innerText(), /Block\s+Used by\s+Work/)
      assert.match(await sheet.getByText("Order").locator("..").innerText(), /Block → Proxy → Direct/)
      await sheet.getByRole("button", { name: "Create route from profile" }).click()
      await page.waitForURL(/\/route\/new\?fromProfile=roscom$/)
    } finally {
      await close()
    }
  })

  test("a destination test tints the cells that hold it", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await search(page).fill("instagram.com")
      await until(async () => (await row(page, "roscom").getAttribute("data-hit")) !== null, "RoscomVPN lit")
      await cell(page, "roscom", 0).getByRole("button", { name: /^Inspect RoscomVPN/ }).click()
      await until(async () => (await sheetOf(page).locator('[data-slice="proxy:domains"]').getAttribute("data-hit")) !== null, "its proxy cell tinted")
      assert.equal(await sheetOf(page).locator("[data-slot=sheet-test-note]").innerText(), "Matches instagram.com", "the tint captioned")
      assert.equal(await sheetOf(page).locator('[data-slice="block:domains"]').getAttribute("data-hit"), null)
    } finally {
      await close()
    }
  })
})

describe("Edit, Settings and Delete", () => {
  test("pasted text edits its name and entries in one dialog; a rename alone leaves its text out", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await press(row(page, "work"), "Work tools", "Edit")
      const dialog = page.getByRole("dialog", { name: "Edit" })
      const field = dialog.getByLabel("Entries", { exact: true })
      await until(async () => (await field.inputValue()).includes("slack.com"), "the stored text")
      assert.equal(await dialog.getByLabel("Name").inputValue(), "Work tools")
      await dialog.getByLabel("Name").fill("Work apps")
      await field.fill("slack.com\nzoom.us\n")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/lists/work").length === 1, "a save")
      const put = requests("PUT", "api/lists/work")[0]
      assert.deepEqual(bodyOf(put), { kind: "manual", name: "Work apps", text: "slack.com\nzoom.us\n" })
      assert.match(put.ifMatch ?? "", /^"\d+"$/)
      await dialog.waitFor({ state: "detached" })

      await press(row(page, "streaming"), "Streaming", "Edit")
      const again = page.getByRole("dialog", { name: "Edit" })
      await until(async () => (await again.getByLabel("Entries", { exact: true }).inputValue()) !== "", "the stored text")
      await again.getByLabel("Name").fill("Video")
      await again.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/lists/streaming").length === 1, "a rename")
      assert.deepEqual(bodyOf(requests("PUT", "api/lists/streaming")[0]), { kind: "manual", name: "Video" })
      await row(page, "streaming").getByText("Video", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("a name another list holds is refused in the field before a save, and one the daemon refuses as taken stands under it", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await press(row(page, "streaming"), "Streaming", "Edit")
      const dialog = page.getByRole("dialog", { name: "Edit" })
      await until(async () => (await dialog.getByLabel("Entries", { exact: true }).inputValue()) !== "", "the stored text")
      await dialog.getByLabel("Name").fill("work tools")
      await dialog.getByText("Name in use").waitFor()
      assert.equal(await dialog.getByRole("button", { name: "Save", exact: true }).isEnabled(), false)
      await page.route("**/api/lists/streaming", (r) => (r.request().method() !== "PUT" ? r.continue()
        : r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "nameTaken", message: "That name is already in use." }) })), { times: 1 })
      await dialog.getByLabel("Name").fill("Office")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await dialog.getByText("Name in use").waitFor()
      assert.equal(await dialog.getByLabel("Name").getAttribute("aria-invalid"), "true")
      await dialog.getByLabel("Name").fill("Office 2")
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => daemon.list("streaming").name === "Office 2", "the rename lands")
    } finally {
      await close()
    }
  })

  test("a failing feed says why with Retry now in its Sheet, and its Settings rename it and pause it, the URL kept unseen", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await press(row(page, "ads"), "Ad feed", "Settings")
      const dialog = page.getByRole("dialog", { name: "Settings" })
      assert.equal(await dialog.getByLabel("Name").inputValue(), "Ad feed")
      await dialog.getByLabel("Name").fill("Ads")
      await dialog.getByRole("radio", { name: "Off" }).click()
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/lists/ads").length === 1, "a save")
      const body = bodyOf(requests("PUT", "api/lists/ads")[0])
      assert.deepEqual([body.kind, body.name, body.paused], ["feed", "Ads", true])
      assert.equal("url" in body, false, "the URL left out, kept as stored")
      await dialog.waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("Settings open over a bundle's Sheet: Escape closes the dialog alone, and a save lands with the Sheet still open", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await cell(page, "geosite", 0).getByRole("button", { name: /^Inspect geosite\.dat/ }).click()
      const sheet = page.getByRole("dialog", { name: "geosite.dat" })
      const settings = sheet.locator("[data-slot=sheet-header]").getByRole("button", { name: "Settings" })
      await settings.click()
      const dialog = page.getByRole("dialog", { name: "Settings" })
      await dialog.getByLabel("Name").waitFor()
      /* Radix hands Escape to the dialog as its layers re-render, a frame after it draws: sooner than a finger, never than a test. */
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "detached" })
      assert.equal(await sheet.isVisible(), true, "the Sheet stays")
      await until(() => settings.evaluate((el) => el === document.activeElement), "the keys back on Settings")
      await settings.click()
      await dialog.getByRole("radio", { name: "Off" }).click()
      await dialog.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/lists/geosite").length === 1, "a save")
      assert.equal(bodyOf(requests("PUT", "api/lists/geosite")[0]).paused, true)
      await dialog.waitFor({ state: "detached" })
      assert.equal(await sheet.isVisible(), true, "the Sheet stays after a save")
      await sheet.locator("[data-slot=feed-meta]").getByText("Auto-refresh off").waitFor()
    } finally {
      await close()
    }
  })

  test("a failing bundle's Sheet offers Retry now", async () => {
    seed()
    daemon.changeList("geoip", { fetch: { ...daemon.list("geoip").fetch, outcome: "failed", failures: 2, failureCode: "timeout" } })
    const { page, close } = await open("rulesets")
    try {
      await cell(page, "geoip", 0).getByRole("button", { name: /^Inspect geoip\.dat/ }).click()
      const banner = sheetOf(page).locator("[data-slot=trouble]")
      await banner.getByText(/Refresh failing: Timeout/).waitFor()
      await banner.getByRole("button", { name: "Retry now" }).click()
      await until(() => requests("POST", "api/lists/geoip/refresh").length === 1, "a refresh")
    } finally {
      await close()
    }
  })

  test("Delete of a list rules use first fixes those rules; one no rule uses goes from the table", async () => {
    seed([manualList("spare", "Spare")])
    const { page, close } = await open("rulesets")
    try {
      await press(row(page, "work"), "Work tools", "Delete")
      const dialog = page.getByRole("alertdialog")
      await dialog.getByText(/Home/).first().waitFor()
      assert.equal(requests("DELETE", "api/lists/work").length, 0, "nothing deleted while rules use it")
      await dialog.press("Escape")
      await dialog.waitFor({ state: "detached" })
      await press(row(page, "spare"), "Spare", "Delete")
      const confirm = page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true })
      await until(() => confirm.isEnabled(), "Delete enables")
      await confirm.click()
      await until(() => requests("DELETE", "api/lists/spare").length === 1, "the delete")
      await row(page, "spare").waitFor({ state: "detached" })
      assert.match(page.url(), /\/rulesets$/)
    } finally {
      await close()
    }
  })

  test("a bundle deleted while its Sheet is open closes the Sheet", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await cell(page, "geoip", 0).getByRole("button", { name: /^Inspect geoip\.dat/ }).click()
      await sheetOf(page).locator("tr[data-tag]").first().waitFor()
      daemon.changeList("geoip", null)
      await sheetOf(page).waitFor({ state: "detached" })
      await row(page, "geoip").waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })
})

describe("the Sheet's focus", () => {
  test("it opens on a bundle's tag search and a profile's Close button, never on Refresh", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await cell(page, "geosite", 0).locator("[data-inspect=geosite]").click()
      const sheet = sheetOf(page)
      await until(() => focused(tagSearch(sheet)), "the keys on Search tags")
      assert.equal(await focused(sheet.getByRole("button", { name: "Refresh", exact: true })), false)
      await page.keyboard.press("Escape")
      await sheet.waitFor({ state: "detached" })

      await cell(page, "roscom", 0).locator("[data-inspect=roscom]").click()
      await until(() => focused(sheet.locator("[data-slot=sheet-close]")), "the keys on Close")
      await page.keyboard.press("Shift+Tab")
      assert.equal(await sheet.evaluate((el) => el.contains(document.activeElement)), true, "Shift+Tab stays trapped inside the Sheet")
      await page.keyboard.press("Tab")
      await until(() => focused(sheet.locator("[data-slot=sheet-close]")), "Tab returns to Close")
      await page.keyboard.press("Enter")
      await sheet.waitFor({ state: "detached" })
      assert.equal(requests("POST", "api/lists/roscom/refresh").length, 0, "Enter refreshes nothing")
    } finally {
      await close()
    }
  })

  for (const [where, size, scope] of [
    ["at 1280×800", { width: 1280, height: 800 }, "[data-slot=lists-table]"],
    ["on a 390×844 phone", { width: 390, height: 844, touch: true }, "[data-slot=lists-cards]"],
  ]) {
    test(`${where}, Escape and × close it onto the chip that opened it`, async () => {
      seed()
      const { page, close } = await open("rulesets", size)
      try {
        for (const id of ["geosite", "roscom"]) {
          const chip = page.locator(`${scope} [data-inspect=${id}]`)
          const sheet = sheetOf(page)
          await chip.click()
          await sheet.waitFor()
          if (size.touch) await until(() => focused(sheet.locator("[data-slot=sheet-close]")), "under a finger, the keys on Close, no keyboard raised")
          assert.equal(await focused(sheet.getByRole("button", { name: "Refresh", exact: true })), false, `${id}: Refresh never takes the keys`)
          await page.keyboard.press("Shift+Tab")
          assert.equal(await sheet.evaluate((el) => el.contains(document.activeElement)), true, `${id}: Shift+Tab never leaks out of the Sheet`)
          await page.keyboard.press("Escape")
          await sheet.waitFor({ state: "detached" })
          await until(() => focused(chip), `${id}: Escape gives the keys back to its chip`)

          await chip.click()
          await sheet.waitFor()
          await sheet.getByRole("button", { name: "Close" }).click()
          await sheet.waitFor({ state: "detached" })
          await until(() => focused(chip), `${id}: × gives the keys back to its chip`)
        }
      } finally {
        await close()
      }
    })
  }
})

