// Rulesets end to end against the fake daemon: the table, its search and destination test, Add, a feed's Refresh, a row expanded in
// place to what its list holds (a pasted list's entries, a bundle's tags, a profile's lists, a feed's URL and schedule), a rename in
// the row, the ask before a draft goes, and Delete.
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
const shownIds = (page) => table(page).locator("tbody tr[data-list]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-list")))
const search = (page) => page.getByRole("searchbox", { name: "Search rulesets, tags, or test a domain or IP" }).or(page.getByRole("textbox", { name: "Search rulesets, tags, or test a domain or IP" }))
const tagSearch = (scope) => scope.getByRole("searchbox", { name: "Search tags" }).or(scope.getByRole("textbox", { name: "Search tags" }))
/** The expanded row's detail in the table. */
const detailOf = (page) => table(page).locator("[data-slot=list-detail-row] [data-slot=list-detail]")
/** A row's name, the press that expands it. */
const nameOf = (page, id, name) => cell(page, id, 0).getByRole("button", { name, exact: true })
const expand = async (page, id, name) => {
  await nameOf(page, id, name).click()
  await detailOf(page).waitFor()
}
const bodyOf = (r) => JSON.parse(r.body)
const noSideScroll = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
/** The test's verdict, and whether it stands over the rows, the table or the cards, whichever is drawn. */
const verdictOver = (page) => page.evaluate(() => {
  const note = document.querySelector("[data-slot=test-note]")
  const rows = [...document.querySelectorAll("[data-slot=lists-table], [data-slot=lists-cards]")].find((el) => el.getBoundingClientRect().height > 0)
  if (!note || !rows) return null
  return { words: note.textContent, above: note.getBoundingClientRect().bottom <= rows.getBoundingClientRect().top && !!(note.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING) }
})

describe("Rulesets", () => {
  test("the table names each list with its kind, what it holds, its trouble and the routes that use it, its actions outlined", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "geosite").waitFor()
      assert.deepEqual(await shownIds(page), ["ads", "geoip", "geosite", "roscom", "streaming", "work"], "every list, by name")
      assert.deepEqual(await page.locator("[data-slot=lists-table] th").evaluateAll((ths) => ths.map((th) => th.textContent)), ["Name", "Used by", "Actions"])
      assert.equal(await cell(page, "geosite", 0).locator(".sr-only").textContent(), "Feed · bundle", "a kind is heard beside its name")
      assert.equal(await cell(page, "work", 0).locator(".sr-only").textContent(), "Manual")
      assert.equal(await cell(page, "geosite", 0).locator("[data-slot=row-trouble]").innerText(), "Missing tag: anthropic-beta", "a trouble under its Name")
      assert.equal(await cell(page, "ads", 0).locator("[data-slot=row-trouble]").innerText(), "Timeout")
      assert.equal(await cell(page, "streaming", 0).locator("[data-slot=row-trouble]").count(), 0, "a sound list says nothing under its Name")
      /* What each list holds, quiet beside its name. */
      for (const [id, words] of [["geosite", "5 tags"], ["roscom", "4 lists"], ["work", "18 entries"], ["ads", "48.2k domains"]]) {
        assert.match(await cell(page, id, 0).innerText(), new RegExp(`${words}`), `${id}: ${words}`)
      }
      assert.doesNotMatch(await cell(page, "roscom", 0).innerText(), /cells?\b/, "no cells said")
      assert.equal(await cell(page, "geosite", 1).innerText(), "Home", "a route by its name alone")
      assert.match(await cell(page, "work", 1).innerText(), /^Home\s+Work$/)
      /* A feed's age is its outlined Refresh, whose name says the age it shows; a pasted list's is quiet words. */
      const refresh = row(page, "geoip").getByRole("button", { name: "Refresh geoip.dat, 2h ago" })
      assert.match(await refresh.innerText(), /2h ago$/)
      assert.equal(await refresh.getAttribute("aria-label"), null, "its name is its words, the shown age among them")
      assert.match(await refresh.getAttribute("class"), /\bborder\b/, "outlined")
      assert.match(await cell(page, "work", 2).innerText(), /^Edited .+ ago$/)
      const labels = (id) => cell(page, id, 2).getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label") ?? b.textContent))
      assert.deepEqual(await labels("roscom"), ["Refresh RoscomVPN, 42m ago", "Create route from RoscomVPN", "Delete RoscomVPN"])
      assert.deepEqual(await labels("work"), ["Delete Work tools"], "no Edit, no Settings")
      assert.equal(await table(page).getByRole("button", { name: /^Settings|^Edit / }).count(), 0)
      const oneLine = await table(page).locator("tbody td:last-child > span").evaluateAll((cs) => cs.map((c) => Math.round(c.getBoundingClientRect().height)))
      assert.equal(Math.max(...oneLine) <= 40, true, `every row's actions on one line: ${oneLine}`)
      const deletes = await table(page).getByRole("button", { name: /^Delete / }).evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().right)))
      assert.equal(new Set(deletes).size, 1, `every Delete at one edge: ${deletes}`)
      const heights = await table(page).locator("tbody tr[data-list]").evaluateAll((rows) => rows.filter((r) => r.querySelectorAll("td:nth-child(2) a").length <= 1).map((r) => Math.round(r.getBoundingClientRect().height)))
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

  test("a row expands in place, one at a time, from its name or its ground, and the address names it", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      const name = nameOf(page, "geosite", "geosite.dat")
      await name.click()
      await detailOf(page).waitFor()
      assert.equal(await name.getAttribute("aria-expanded"), "true")
      assert.match(page.url(), /\?inspect=geosite$/)
      assert.equal(await table(page).locator("[data-slot=list-detail-row]").count(), 1)
      /* Its ground expands another, and the first folds. */
      await cell(page, "roscom", 1).click({ position: { x: 4, y: 4 } })
      await detailOf(page).locator("[data-slot=profile]").waitFor()
      assert.equal(await table(page).locator("[data-slot=list-detail-row]").count(), 1, "one at a time")
      assert.equal(await name.getAttribute("aria-expanded"), "false")
      /* A press of a link or a button in the row leaves it be. */
      await row(page, "roscom").getByRole("button", { name: /^Refresh RoscomVPN/ }).click()
      assert.match(page.url(), /\?inspect=roscom$/)
      await nameOf(page, "roscom", "RoscomVPN").click()
      await table(page).locator("[data-slot=list-detail-row]").waitFor({ state: "detached" })
      assert.match(page.url(), /\/rulesets$/)
      /* Nothing repeats the row's own actions, and nothing asks about an order or what else. */
      await expand(page, "roscom", "RoscomVPN")
      const detail = detailOf(page)
      assert.equal(await detail.getByRole("button", { name: /Refresh|Create route|Delete|Settings/ }).count(), 0)
      assert.doesNotMatch(await detail.innerText(), /Order|Everything else|Feed settings/)
    } finally {
      await close()
    }
  })

  test("?inspect= opens its row, scrolled into view", async () => {
    seed()
    const { page, close } = await open("rulesets?inspect=work", { width: 1280, height: 420 })
    try {
      await detailOf(page).locator("[data-slot=entries]").waitFor()
      const box = await row(page, "work").boundingBox()
      assert.ok(box !== null && box.y >= 0 && box.y < 420, `the row in view: ${box?.y}`)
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
      await expand(page, "geosite", "geosite.dat")
      const detail = detailOf(page)
      await detail.locator("tr[data-tag]").first().waitFor()
      assert.equal(await tagSearch(detail).inputValue(), "category-ads", "the detail opens on the search that found it")
      await until(async () => (await detail.locator("tr[data-tag]").count()) === 1, "that tag alone")
      await tagSearch(detail).fill("")
      await until(async () => (await detail.locator("tr[data-tag]").count()) === 6, "cleared, every tag")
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
      assert.ok((await row(page, "geosite").getAttribute("class")).includes("data-[hit]:border-brand"), "the row edged in the brand's ink")
      assert.match(await home.getAttribute("href"), /\/routes\/home\?rule=h1$/, "it opens the route at the rule that wins")
      assert.notEqual(await row(page, "work").getAttribute("data-dim"), null, "a list without it dims")
      const ids = await shownIds(page)
      const lit = await table(page).locator("tbody tr[data-list]").evaluateAll((rows) => rows.map((r) => r.hasAttribute("data-hit")))
      assert.equal(ids[0], "geosite", "the list a winning rule takes it through leads")
      assert.equal(lit.indexOf(false), lit.filter(Boolean).length, `the lit rows before the dim ones: ${ids}`)
      const verdict = await verdictOver(page)
      const held = lit.filter(Boolean).length
      assert.equal(verdict?.words, `${held} ${held === 1 ? "ruleset matches" : "rulesets match"} youtube.com`)
      assert.equal(verdict.above, true, "the verdict over the table")

      await expand(page, "geosite", "geosite.dat")
      const detail = detailOf(page)
      await detail.locator("tr[data-tag]").first().waitFor()
      const order = await detail.locator("tr[data-tag]").evaluateAll((rows) => rows.map((r) => [r.getAttribute("data-tag"), r.hasAttribute("data-hit")]))
      assert.deepEqual(order.slice(0, 3), [["youtube", true], ["google", true], ["anthropic-beta", false]], "the tags that hold it pinned first, then the missing one")
      assert.equal(await tagSearch(detail).inputValue(), "", "a destination never fills the tag search")
      assert.equal(await detail.locator("[data-slot=detail-test-note]").innerText(), "Pinned matches for youtube.com", "the tint captioned")

      await search(page).fill("8.8.8.8")
      await until(async () => (await verdictOver(page))?.words === "No ruleset matches 8.8.8.8", "no list holds it, said over the rows")
      assert.equal(await table(page).locator("tbody tr[data-hit]").count(), 0)

      await search(page).fill("10.0.0.1")
      await page.getByRole("status").filter({ hasText: /Private IPs/ }).waitFor()
      assert.equal(await row(page, "geosite").getAttribute("data-hit"), null, "no answer stands for a refused destination")
    } finally {
      await close()
    }
  })

  test("a bundle's detail lists its tags in a bounded frame, missing ones first, each with the rules that use it; its trouble opens the route", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await expand(page, "geosite", "geosite.dat")
      const detail = detailOf(page)
      const rows = detail.locator("tr[data-tag]")
      await rows.first().waitFor()
      assert.equal(await rows.first().getAttribute("data-tag"), "anthropic-beta")
      assert.match(await rows.first().innerText(), /Missing/)
      assert.match(await detail.locator('tr[data-tag="youtube"]').innerText(), /412\s+Home\b/)
      assert.equal(await detail.locator("[data-slot=tags-frame]").evaluate((el) => getComputedStyle(el).overflowY), "auto", "the tags scroll in their own frame")
      await detail.getByText("5 tags · 1 missing", { exact: true }).waitFor()
      await tagSearch(detail).fill("net")
      await until(async () => (await rows.count()) === 1, "netflix alone")
      const banner = detail.locator("[data-slot=trouble]")
      assert.match(await banner.innerText(), /Missing tag: anthropic-beta/)
      assert.match(await banner.innerText(), /Used by Home\b/)
      await banner.getByRole("link", { name: /Open Home/ }).click()
      await page.waitForURL(/\/routes\/home\?rule=h5$/)
    } finally {
      await close()
    }
  })

  test("a feed's Refresh reads it now from its row, and a failing feed's detail offers Retry now", async () => {
    seed()
    daemon.changeList("geoip", { fetch: { ...daemon.list("geoip").fetch, outcome: "failed", failures: 2, failureCode: "timeout" } })
    const { page, close } = await open("rulesets")
    try {
      await row(page, "ads").getByRole("button", { name: /^Refresh Ad feed/ }).click()
      await until(() => requests("POST", "api/lists/ads/refresh").length === 1, "a refresh of the feed")
      await expand(page, "ads", "Ad feed")
      assert.match(await detailOf(page).locator("[data-slot=skipped]").innerText(), /^31 skipped lines$/)
      await expand(page, "geoip", "geoip.dat")
      const banner = detailOf(page).locator("[data-slot=trouble]")
      await banner.getByText(/Refresh failing: Timeout/).waitFor()
      await banner.getByRole("button", { name: "Retry now" }).click()
      await until(() => requests("POST", "api/lists/geoip/refresh").length === 1, "a refresh")
    } finally {
      await close()
    }
  })

  test("Add takes pasted entries as a list of its own, which opens expanded on Rulesets", async () => {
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
      await detailOf(page).locator("[data-slot=entries]").waitFor()
      assert.match(page.url(), /\/rulesets\?inspect=/, "no page of its own")
    } finally {
      await close()
    }
  })

  test("Add reads a URL first and says what it holds; a URL a feed reads already opens that feed's row", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await page.getByRole("button", { name: "Add ruleset", exact: true }).click()
      const dialog = page.getByRole("dialog", { name: "Add ruleset" })
      await dialog.getByLabel("URL or entries").fill("https://cdn.example/rules/geosite.dat")
      await dialog.getByText("Already added as geosite.dat").waitFor()
      await dialog.getByRole("button", { name: "Open geosite.dat" }).click()
      await detailOf(page).locator("[data-slot=tags]").waitFor()
      assert.match(page.url(), /\?inspect=geosite$/)

      await page.getByRole("button", { name: "Add ruleset", exact: true }).click()
      await dialog.getByLabel("URL or entries").fill("https://lists.example/more-ads.txt")
      await dialog.getByText(/^Single list · /).waitFor()
      assert.equal(await dialog.getByLabel("Name").inputValue(), "more-ads.txt")
      await dialog.getByLabel("URL or entries").fill("https://mirror.example/geo/geoip.dat")
      await dialog.getByText(/bundle · /).waitFor()
      await dialog.getByLabel("Name").fill("Mirror geoip")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await dialog.waitFor({ state: "detached" })
      const body = bodyOf(requests("PUT", "api/lists").at(-1))
      assert.deepEqual([body.kind, body.url, body.name], ["feed", "https://mirror.example/geo/geoip.dat", "Mirror geoip"])
      await until(async () => (await table(page).locator("tr[data-expanded]").innerText()).includes("Mirror geoip"), "the bundle added opens expanded")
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

  test("below 40rem each list is a card of its Name, Used by and a bar of its actions, expanding in place, and nothing scrolls sideways", async () => {
    seed()
    const { page, close } = await open("rulesets", { width: 390, height: 844, touch: true })
    try {
      const cards = page.locator("[data-slot=lists-cards] > li")
      await cards.first().waitFor()
      assert.equal(await cards.count(), 6)
      assert.equal(await table(page).isVisible(), false)
      const work = page.locator('[data-slot=lists-cards] li[data-list="work"]')
      assert.deepEqual(await work.locator(".grid > :first-child").allInnerTexts(), ["Used by"])
      const bar = work.locator("> .border-t").first()
      assert.match(await bar.innerText(), /Edited .+ ago/)
      assert.deepEqual(await bar.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label"))), ["Delete Work tools"])
      const roscom = page.locator('[data-slot=lists-cards] li[data-list="roscom"]')
      assert.deepEqual(await roscom.locator("> .border-t").first().getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label") ?? b.textContent)),
        ["Refresh RoscomVPN, 42m ago", "Create route from RoscomVPN", "Delete RoscomVPN"])
      assert.equal(await noSideScroll(page), true)
      /* A route link's hit area takes nothing of the name's controls above it. */
      const streaming = page.locator('[data-slot=lists-cards] li[data-list="streaming"]')
      await streaming.scrollIntoViewIfNeeded()
      const pencil = await streaming.getByRole("button", { name: "Rename Streaming" }).boundingBox()
      const held = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label") ?? null,
        { x: pencil.x + pencil.width / 2, y: pencil.y + pencil.height - 1 })
      assert.equal(held, "Rename Streaming", "the pencil's lower edge is its own")
      /* A list no route uses says nothing of it. */
      const unused = await cards.evaluateAll((lis) => lis.filter((li) => li.querySelector(".grid") === null).map((li) => li.getAttribute("data-list")))
      for (const id of unused) assert.equal(await page.locator(`[data-slot=lists-cards] li[data-list="${id}"] a`).count(), 0, `${id} has no route link`)
      /* Its age at the bar's start, its buttons at its end. */
      const age = await bar.getByText(/Edited .+ ago/).boundingBox()
      const del = await bar.getByRole("button", { name: "Delete Work tools" }).boundingBox()
      const barBox = await bar.boundingBox()
      assert.ok(age.x - barBox.x < 4 && barBox.x + barBox.width - (del.x + del.width) < 4, "the bar balanced")
      await roscom.getByRole("button", { name: "RoscomVPN", exact: true }).click()
      const detail = roscom.locator("[data-slot=list-detail]")
      await detail.locator('[data-slice="proxy:domains"]').waitFor()
      assert.equal(await noSideScroll(page), true, "expanded, nothing past the screen's edge")
      const box = await detail.boundingBox()
      const card = await roscom.boundingBox()
      assert.ok(box.x >= card.x && box.x + box.width <= card.x + card.width + 0.5, "the detail inside its card")
    } finally {
      await close()
    }
  })
})

describe("a profile's detail", () => {
  test("it lists its lists flat, sites before IPs, with their counts and the routes that use each, and nothing of an order", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await expand(page, "roscom", "RoscomVPN")
      const detail = detailOf(page)
      const lists = detail.locator("tr[data-slice]")
      assert.deepEqual(await lists.evaluateAll((rs) => rs.map((r) => r.getAttribute("data-slice"))), ["block:domains", "proxy:domains", "direct:domains", "direct:ips"])
      assert.deepEqual(await detail.locator("th").allInnerTexts(), ["List", "Entries", "Used by"])
      assert.match(await detail.locator('[data-slice="block:domains"]').innerText(), /^Block sites\s+743 domains\s+Work$/)
      assert.match(await detail.locator('[data-slice="proxy:domains"]').innerText(), /^Proxy sites\s+1,906 domains\s+Home$/)
      assert.match(await detail.locator('[data-slice="direct:ips"]').innerText(), /^Direct IPs\s+36,912 IPs\s+Home$/)
      assert.doesNotMatch(await detail.innerText(), /Order|Everything else|cells?\b|block:domains/)
    } finally {
      await close()
    }
  })

  test("a destination test tints the lists that hold it", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await search(page).fill("instagram.com")
      await until(async () => (await row(page, "roscom").getAttribute("data-hit")) !== null, "RoscomVPN lit")
      assert.match(await cell(page, "roscom", 0).locator("[data-slot=found]").innerText(), /Proxy sites/)
      await expand(page, "roscom", "RoscomVPN")
      await until(async () => (await detailOf(page).locator('[data-slice="proxy:domains"]').getAttribute("data-hit")) !== null, "its proxy list tinted")
      assert.equal(await detailOf(page).locator("[data-slot=detail-test-note]").innerText(), "Matches instagram.com", "the tint captioned")
      assert.equal(await detailOf(page).locator('[data-slice="block:domains"]').getAttribute("data-hit"), null)
    } finally {
      await close()
    }
  })
})

describe("edits in place", () => {
  test("a pasted list's entries hold a draft until Save, which sends its name as stored and the text", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await expand(page, "work", "Work tools")
      const detail = detailOf(page)
      const field = detail.getByLabel("Entries", { exact: true })
      await until(async () => (await field.inputValue()).includes("slack.com"), "the stored text")
      assert.equal(await detail.getByRole("button", { name: "Save", exact: true }).isEnabled(), false, "nothing to save yet")
      await field.fill("slack.com\nzoom.us\n")
      await detail.getByText("2 entries").waitFor()
      await detail.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/lists/work").length === 1, "a save")
      const put = requests("PUT", "api/lists/work")[0]
      assert.deepEqual(bodyOf(put), { kind: "manual", name: "Work tools", text: "slack.com\nzoom.us\n" })
      assert.match(put.ifMatch ?? "", /^"\d+"$/)
      await until(async () => (await detail.getByRole("button", { name: "Discard", exact: true }).count()) === 0 || !(await detail.getByRole("button", { name: "Discard", exact: true }).isVisible()), "the draft landed")
    } finally {
      await close()
    }
  })

  test("the pencil renames in the row at once, the text kept; Escape puts the name back; a name another list holds is refused under it", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "streaming").getByRole("button", { name: "Rename Streaming" }).click()
      const field = row(page, "streaming").getByLabel("Name of Streaming")
      await field.fill("Video")
      await field.press("Enter")
      await until(() => requests("PUT", "api/lists/streaming").length === 1, "a rename")
      assert.deepEqual(bodyOf(requests("PUT", "api/lists/streaming")[0]), { kind: "manual", name: "Video" })
      await nameOf(page, "streaming", "Video").waitFor()
      assert.equal(await table(page).locator("[data-slot=list-detail-row]").count(), 0, "a rename expands nothing")

      await row(page, "ads").getByRole("button", { name: "Rename Ad feed" }).click()
      const ads = row(page, "ads").getByLabel("Name of Ad feed")
      await ads.fill("work tools")
      await row(page, "ads").getByText("Name in use").waitFor()
      await ads.press("Escape")
      await nameOf(page, "ads", "Ad feed").waitFor()
      assert.equal(requests("PUT", "api/lists/ads").length, 0, "nothing sent")

      await row(page, "ads").getByRole("button", { name: "Rename Ad feed" }).click()
      await row(page, "ads").getByLabel("Name of Ad feed").fill("Ads")
      await row(page, "ads").getByRole("button", { name: "Save name" }).click()
      await until(() => requests("PUT", "api/lists/ads").length === 1, "a feed's rename")
      const body = bodyOf(requests("PUT", "api/lists/ads")[0])
      assert.deepEqual([body.kind, body.name, "url" in body], ["feed", "Ads", false], "the URL kept as stored")
    } finally {
      await close()
    }
  })

  test("a feed's URL and refresh save together in its source bar, the URL kept unseen", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await expand(page, "ads", "Ad feed")
      const bar = detailOf(page).locator("[data-slot=feed-source]")
      assert.equal(await bar.getByLabel("URL").inputValue(), "https://raw.githubusercontent.com/org/lists/main/ads.txt")
      assert.equal(await bar.getByRole("button", { name: "Save", exact: true }).count(), 0, "Save only once something is edited")
      await bar.getByRole("radio", { name: "Off" }).click()
      await bar.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/lists/ads").length === 1, "a save")
      const body = bodyOf(requests("PUT", "api/lists/ads")[0])
      assert.deepEqual([body.kind, body.name, body.paused], ["feed", "Ad feed", true])
      assert.equal("url" in body, false, "the URL left out, kept as stored")
      await cell(page, "ads", 2).getByText("Auto-refresh off").waitFor()

      /* A rename of the feed is no Save of its source: no Discard or Save comes and goes there. */
      await page.evaluate(() => {
        const bar = document.querySelector("[data-slot=list-detail] [data-slot=feed-source]")
        window.flashed = false
        new MutationObserver(() => { if ([...bar.querySelectorAll("button")].some((b) => /^(Save|Discard)$/.test(b.textContent.trim()))) window.flashed = true })
          .observe(bar, { childList: true, subtree: true })
      })
      await row(page, "ads").getByRole("button", { name: "Rename Ad feed" }).click()
      await row(page, "ads").getByLabel("Name of Ad feed").fill("Ads")
      await row(page, "ads").getByLabel("Name of Ad feed").press("Enter")
      await until(() => requests("PUT", "api/lists/ads").length === 2, "a rename")
      await nameOf(page, "ads", "Ads").waitFor()
      assert.equal(await page.evaluate(() => window.flashed), false, "no Discard or Save flashed in the source bar")
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Rename Ads", "the focus back on the pencil")
    } finally {
      await close()
    }
  })

  test("collapsing or switching rows over a draft asks first; leaving the page asks too", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await expand(page, "work", "Work tools")
      const field = detailOf(page).getByLabel("Entries", { exact: true })
      await until(async () => (await field.inputValue()).includes("slack.com"), "the stored text")
      await field.fill("slack.com\n")
      await nameOf(page, "streaming", "Streaming").click()
      const ask = page.getByRole("alertdialog", { name: "Discard changes to Work tools?" })
      await ask.waitFor()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.match(page.url(), /\?inspect=work$/, "kept")
      assert.equal(await field.inputValue(), "slack.com\n")

      await page.getByRole("link", { name: "Events" }).first().click()
      const leave = page.getByRole("alertdialog")
      await leave.waitFor()
      await leave.getByRole("button", { name: "Keep editing" }).click()
      await leave.waitFor({ state: "detached" })
      assert.match(page.url(), /\/rulesets\?inspect=work$/)

      /* The sidebar's Rulesets, the same page with no row, asks too. */
      await page.getByRole("link", { name: "Rulesets" }).first().click()
      await leave.waitFor()
      await leave.getByRole("button", { name: "Keep editing" }).click()
      await leave.waitFor({ state: "detached" })
      assert.match(page.url(), /\/rulesets\?inspect=work$/)
      assert.equal(await field.inputValue(), "slack.com\n")

      /* A search or Needs attention that would hide the row keeps it while it holds a draft. */
      await search(page).fill("geo")
      await until(async () => (await shownIds(page)).includes("geosite"), "the search's rows")
      assert.deepEqual((await shownIds(page)).includes("work"), true, "the held row stays")
      assert.equal(await field.inputValue(), "slack.com\n", "its draft kept")
      await search(page).fill("")
      await page.getByRole("button", { name: /^Needs attention/ }).click()
      await until(async () => !(await shownIds(page)).includes("streaming"), "the troubled rows")
      assert.equal(await field.inputValue(), "slack.com\n", "its draft kept")
      await page.getByRole("button", { name: /^Needs attention/ }).click()

      await nameOf(page, "work", "Work tools").click()
      await ask.waitFor()
      await ask.getByRole("button", { name: "Discard", exact: true }).click()
      await table(page).locator("[data-slot=list-detail-row]").waitFor({ state: "detached" })
      assert.match(page.url(), /\/rulesets$/)
      assert.equal(requests("PUT", "api/lists/work").length, 0, "nothing saved")
    } finally {
      await close()
    }
  })

  test("Delete of a list rules use first fixes those rules; one no rule uses goes from the table", async () => {
    seed([manualList("spare", "Spare")])
    const { page, close } = await open("rulesets")
    try {
      await row(page, "work").getByRole("button", { name: "Delete Work tools" }).click()
      const dialog = page.getByRole("alertdialog")
      await dialog.getByText(/Home/).first().waitFor()
      assert.equal(requests("DELETE", "api/lists/work").length, 0, "nothing deleted while rules use it")
      await dialog.press("Escape")
      await dialog.waitFor({ state: "detached" })
      await row(page, "spare").getByRole("button", { name: "Delete Spare" }).click()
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

  test("a list deleted while expanded folds away", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await expand(page, "geoip", "geoip.dat")
      await detailOf(page).locator("tr[data-tag]").first().waitFor()
      daemon.changeList("geoip", null)
      await row(page, "geoip").waitFor({ state: "detached" })
      assert.equal(await table(page).locator("[data-slot=list-detail-row]").count(), 0)
    } finally {
      await close()
    }
  })
})
