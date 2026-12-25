// Rulesets end to end against the fake daemon: the table, its search and destination test, Add, a feed's Refresh, a row expanded in
// place to what its list holds (a pasted list's entries, a bundle's tags, a profile's lists, a feed's URL and schedule), a rename in
// the row, the ask before a draft goes, and Delete.
import assert from "node:assert/strict"
import { homeLibrary, library, manualList, routeOf, rule } from "./fake-daemon.mjs"
import { daemon, describe, linesOf, open, pressOver, requests, shownWords, test, underPointer, until } from "./page-harness.mjs"

const seed = (extra = []) => {
  const home = homeLibrary()
  daemon.set(library([...home.lists.values(), ...extra], [...home.routes.values()]))
}
const table = (page) => page.locator("[data-slot=lists-table]")
/** The page's own + Add, apart from the sidebar's Add menu. */
const addButton = (page) => page.getByRole("main").getByRole("button", { name: "Add", exact: true })
const row = (page, id) => table(page).locator(`tr[data-list="${id}"]`)
const cell = (page, id, n) => row(page, id).locator("td").nth(n)
const shownIds = (page) => table(page).locator("tbody tr[data-list]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-list")))
const search = (page) => page.getByRole("searchbox", { name: "Search rulesets, tags, or domain/IP" }).or(page.getByRole("textbox", { name: "Search rulesets, tags, or domain/IP" }))
const tagSearch = (scope) => scope.getByRole("searchbox", { name: "Search tags" }).or(scope.getByRole("textbox", { name: "Search tags" }))
/** An expanded row's detail in the table, or the sole expanded detail when `id` is omitted. */
const detailOf = (page, id = null) => table(page).locator(id ? `[data-slot=list-detail-row] [data-slot=list-detail][data-list="${id}"]` : "[data-slot=list-detail-row] [data-slot=list-detail]")
/** A row's name, the press that expands it. */
const nameOf = (page, id, name) => cell(page, id, 0).getByRole("button", { name, exact: true })
const expand = async (page, id, name) => {
  await nameOf(page, id, name).click()
  await detailOf(page, id).waitFor()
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

test("a reset of the fake daemon ends what was still out: a refresh, a slow and a held read, a slow add, and a write still being sent", async () => {
  seed()
  const { csrf } = await (await fetch(`${daemon.url}api/session`)).json()
  const write = (method, path, body) => new Request(daemon.url + path, {
    method, body, duplex: "half", headers: { "X-Sidegate-Csrf": csrf, "Idempotency-Key": path, ...(body && { "Content-Type": "application/json", "If-None-Match": "*" }) },
  })
  const feed = (n) => JSON.stringify({ kind: "feed", name: `Late ${n}`, url: `https://late.example/${n}` })
  daemon.set({ readDelay: { "api/state": 200 }, listFetchMs: 200 })
  const release = daemon.holdReads("api/settings")
  let send
  const sending = new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode(feed(1).slice(0, 9))); send = () => { stream.enqueue(new TextEncoder().encode(feed(1).slice(9))); stream.close() } } })
  assert.equal((await fetch(write("POST", "api/lists/roscom/refresh"))).status, 202)
  const out = [fetch(`${daemon.url}api/state`), fetch(`${daemon.url}api/settings`), fetch(write("PUT", "api/lists", feed(2)))]
  await until(() => daemon.log().filter((r) => r.status === 0).length === out.length, "each at the daemon")
  out.push(fetch(write("PUT", "api/lists", sending)))
  const ended = Promise.allSettled(out)
  await new Promise((done) => setTimeout(done, 50))

  daemon.reset()
  seed()
  const before = JSON.stringify(daemon.lists())
  const releaseNew = daemon.holdReads("api/settings")
  release()
  send()
  await new Promise((done) => setTimeout(done, 350))
  assert.equal(JSON.stringify(daemon.lists()), before)
  assert.deepEqual(daemon.log(), [])
  assert.deepEqual((await ended).map((r) => r.status), ["rejected", "rejected", "rejected", "rejected"], "each request is dropped")
  let answered = false
  const read = fetch(`${daemon.url}api/settings`).then(() => { answered = true })
  await new Promise((done) => setTimeout(done, 100))
  assert.equal(answered, false, "an earlier hold's release leaves the new one")
  releaseNew()
  await read
})

describe("Rulesets", () => {
  test("search matches the Route editor on desktop and shares the row with Add on phones", async () => {
    seed()
    const { page, close } = await open("rulesets", { width: 1440 })
    try {
      const field = page.locator("[data-slot=input-group]").filter({ has: search(page) })
      const bar = field.locator("..")
      const wide = await field.boundingBox()
      const add = await addButton(page).boundingBox()
      const line = await bar.boundingBox()
      assert.equal(wide.width, 576)
      assert.equal(add.y, wide.y)
      assert.ok(Math.abs(add.x + add.width - line.x - line.width) <= 1, "Add stays at the right edge")
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 })
        assert.deepEqual(await linesOf({ Search: field, Add: addButton(page) }), ["Search · Add"], `${width} px`)
        const [phone, beside, row] = [await field.boundingBox(), await addButton(page).boundingBox(), await bar.boundingBox()]
        assert.ok(Math.abs(phone.width + 8 + beside.width - row.width) <= 1, `${width} px: Search fills what Add leaves`)
        assert.ok(await noSideScroll(page))
      }
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.goto(daemon.url + "routes/home")
      const route = page.locator("[data-slot=input-group]").filter({ has: page.getByRole("textbox", { name: "Search rules or domain/IP" }) })
      assert.equal((await route.boundingBox()).width, wide.width)
    } finally { await close() }
  })

  test("the table names each list with its kind, what it holds, its trouble and the routes that use it, its actions outlined", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "geosite").waitFor()
      assert.deepEqual(await shownIds(page), ["ads", "geoip", "geosite", "roscom", "streaming", "work"], "every list, by name")
      assert.deepEqual(await page.locator("[data-slot=lists-table] th").evaluateAll((ths) => ths.map((th) => th.textContent)), ["Name", "Used by", "Actions"])
      assert.equal(await cell(page, "geosite", 0).locator(".sr-only").textContent(), "Feed · bundle", "a kind is heard beside its name")
      assert.equal(await cell(page, "work", 0).locator(".sr-only").textContent(), "Manual")
      /* Single-line rows: no trouble sublines under Name; fetch failures live behind the amber/red Refresh button, as in Sources. */
      assert.equal(await table(page).locator("[data-slot=row-trouble]").count(), 0)
      /* What each list holds, quiet beside its name. */
      for (const [id, words] of [["geosite", "5 tags"], ["roscom", "4 rulesets"], ["work", "18 entries"], ["ads", "48.2k domains"]]) {
        assert.match(await cell(page, id, 0).innerText(), new RegExp(`${words}`), `${id}: ${words}`)
      }
      assert.doesNotMatch(await cell(page, "roscom", 0).innerText(), /cells?\b/, "no cells said")
      assert.equal(await cell(page, "geosite", 1).innerText(), "Home", "a route by its name alone")
      assert.equal(await shownWords(cell(page, "work", 1)), "Home · Work", "routes inline, a dot between them and none before the first")
      /* A feed's age is its outlined Refresh, matching Sources; a failing feed's Refresh is amber with its age, and a pasted list has none. */
      const refresh = row(page, "geoip").getByRole("button", { name: "Refresh geoip.dat, 2h ago" })
      assert.match(await refresh.innerText(), /2h ago$/)
      assert.match(await refresh.getAttribute("class"), /\bborder\b/, "outlined")
      const failingRefresh = row(page, "ads").getByRole("button", { name: "Refresh Ad feed, 3d ago, failing" })
      assert.match(await failingRefresh.getAttribute("class"), /text-warning/, "failing feed Refresh tinted amber as in Sources")
      assert.match(await failingRefresh.innerText(), /3d ago$/)
      assert.equal(await row(page, "ads").locator("[data-slot=list-trouble]").count(), 0, "the failing Refresh says it once: no dot on the kind's mark")
      assert.equal(await cell(page, "ads", 0).locator(".rounded-full").count(), 0, "no dot in the failing list's Name cell")
      assert.equal(await cell(page, "ads", 2).locator(".rounded-full").count(), 0, "no dot in the failing list's Actions cell")
      assert.equal(await cell(page, "ads", 1).locator("[data-entity=route] [data-slot=status-dot]").count(), 1, "only the troubled Home route in Used by carries its corner status dot")
      assert.equal((await cell(page, "work", 2).innerText()).trim(), "", "a pasted list's Delete alone, no age")
      const labels = (id) => cell(page, id, 2).getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label") ?? b.textContent))
      assert.deepEqual(await labels("roscom"), ["Refresh RoscomVPN, 42m ago", "Create route from RoscomVPN", "Delete RoscomVPN"])
      assert.deepEqual(await labels("work"), ["Delete Work tools"], "no Edit, no Settings")
      assert.equal(await table(page).getByRole("button", { name: /^Settings|^Edit / }).count(), 0)
      const oneLine = await table(page).locator("tbody td:last-child > span").evaluateAll((cs) => cs.map((c) => Math.round(c.getBoundingClientRect().height)))
      assert.equal(Math.max(...oneLine) <= 40, true, `every row's actions on one line: ${oneLine}`)
      const deletes = await table(page).getByRole("button", { name: /^Delete / }).evaluateAll((bs) => bs.map((b) => Math.round(b.getBoundingClientRect().right)))
      assert.equal(new Set(deletes).size, 1, `every Delete at one edge: ${deletes}`)
      const variants = await table(page).getByRole("button", { name: /^Delete |^Create route / }).evaluateAll((bs) => bs.map((b) => b.getAttribute("data-variant")))
      assert.deepEqual([...new Set(variants)], ["outline"], "Rulesets row actions use outlined chrome matching Refresh")
      const renameAds = row(page, "ads").getByRole("button", { name: "Rename Ad feed" })
      const pencil = await renameAds.locator("svg").boundingBox()
      assert.deepEqual([Math.round(pencil.width), Math.round(pencil.height)], [14, 14], "inline rename pencil is 14px, matching NameEdit")
      await renameAds.hover()
      await page.waitForTimeout(250)
      assert.equal(await page.locator("[role=tooltip]").count(), 0, "NameEdit hover shows no Rename tooltip")
      assert.equal(await nameOf(page, "ads", "Ad feed").getAttribute("aria-description"), "Expand details", "expand toggle carries accessible description")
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

  test("multiple rows expand in place with zero height shift, the row and its detail on one unified soft ground without an inset edge, and ?inspect= records them", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      const name = nameOf(page, "geosite", "geosite.dat")
      const beforeHeight = (await row(page, "geosite").boundingBox()).height
      const ground = (el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).boxShadow]
      await page.mouse.move(0, 0)
      const [beforeBg, beforeEdge] = await row(page, "geosite").evaluate(ground)
      assert.equal(beforeEdge, "none", "no edge at rest")
      await name.click()
      await detailOf(page, "geosite").waitFor()
      assert.equal(await name.getAttribute("aria-expanded"), "true")
      assert.match(page.url(), /\?inspect=geosite$/)
      assert.equal(await table(page).locator("[data-slot=list-detail-row]").count(), 1)
      /* Zero 1px layout shift; the row and its detail stand on one soft ground with no inset edge. */
      await page.mouse.move(0, 0)
      assert.equal((await row(page, "geosite").boundingBox()).height, beforeHeight, "row height unchanged on expand")
      const detailGround = await table(page).locator("[data-slot=list-detail-row]").evaluate(ground)
      await until(async () => JSON.stringify(await row(page, "geosite").evaluate(ground)) === JSON.stringify(detailGround), "the row and its detail on one ground, once its colour settles")
      assert.notEqual(detailGround[0], beforeBg, "an expanded row stands on its own ground")
      assert.equal(detailGround[1], "none", "no inset left stripe on expanded rows")
      /* Under the pointer the row's name draws no box of its own: the row's hover is the only one. */
      await name.hover()
      assert.equal(await name.evaluate((el) => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)", "no inner box around the name")
      /* Expanding a second row keeps the first row open too. */
      await cell(page, "roscom", 1).click({ position: { x: 4, y: 4 } })
      await detailOf(page, "roscom").locator("[data-slot=profile]").waitFor()
      assert.equal(await table(page).locator("[data-slot=list-detail-row]").count(), 2, "multiple rows open simultaneously")
      assert.equal(await name.getAttribute("aria-expanded"), "true")
      assert.match(page.url(), /\?inspect=geosite%2Croscom$|\?inspect=geosite,roscom$/)
      /* A press of a link or a button in the row leaves expanded rows untouched. */
      await row(page, "roscom").getByRole("button", { name: /^Refresh RoscomVPN/ }).click()
      assert.equal(await table(page).locator("[data-slot=list-detail-row]").count(), 2)
      /* Collapsing one leaves the other open; collapsing the last clears ?inspect=. */
      await name.click()
      await detailOf(page, "geosite").waitFor({ state: "detached" })
      assert.equal(await table(page).locator("[data-slot=list-detail-row]").count(), 1)
      assert.match(page.url(), /\?inspect=roscom$/)
      const detail = detailOf(page, "roscom")
      assert.equal(await detail.getByRole("button", { name: /Refresh|Create route|Delete|Settings/ }).count(), 0)
      assert.doesNotMatch(await detail.innerText(), /Order|Everything else|Feed settings/)
      await nameOf(page, "roscom", "RoscomVPN").click()
      await table(page).locator("[data-slot=list-detail-row]").waitFor({ state: "detached" })
      assert.match(page.url(), /\/rulesets$/)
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

  test("the toolbar is Search and Add alone, and a text search filters by name, kind and tag", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "geosite").waitFor()
      assert.equal(await page.getByRole("button", { name: /^Needs attention/ }).count(), 0, "no attention filter")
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
      await detail.locator("tr[data-slice]").first().waitFor()
      assert.equal(await tagSearch(detail).inputValue(), "category-ads", "the detail opens on the search that found it")
      await until(async () => (await detail.locator("tr[data-slice]").count()) === 1, "that tag alone")
      await tagSearch(detail).fill("")
      await until(async () => (await detail.locator("tr[data-slice]").count()) === 6, "cleared, every tag")
      await search(page).fill("nothing-here")
      await page.getByText("No match").waitFor()
    } finally {
      await close()
    }
  })

  for (const theme of ["light", "dark"]) for (const [what, width] of [["row", 1440], ["card", 600]]) test(`a ${what} answers the pointer closed, open and found by a test, and an open row's detail does not, in ${theme}`, async () => {
    seed()
    const { page, close } = await open("rulesets", { theme, width })
    try {
      const at = (id) => page.locator(`${what === "row" ? "tr" : "li"}[data-list="${id}"]`)
      const answers = async (id, state) => {
        const { rest, hovered } = await underPointer(page, at(id), { position: { x: 4, y: 4 } })
        assert.notEqual(hovered, rest, state)
      }
      await at("geosite").waitFor()
      await answers("geosite", "closed")
      await at("geosite").getByRole("button", { name: "geosite.dat", exact: true }).click()
      await page.locator("[data-slot=list-detail]").waitFor()
      await answers("geosite", "open")
      if (what === "row") {
        const { rest, hovered } = await underPointer(page, page.locator("[data-slot=list-detail-row]"), { position: { x: 4, y: 4 } })
        assert.equal(hovered, rest, "the detail, which a press doesn't close")
      }
      await search(page).fill("youtube.com")
      await until(async () => (await at("geosite").getAttribute("data-hit")) !== null, "geosite.dat found")
      await answers("geosite", "found and open")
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
      assert.equal(await verdictOver(page), null, "matching rows speak for themselves without a redundant match-count line")

      await expand(page, "geosite", "geosite.dat")
      const detail = detailOf(page)
      await detail.locator("tr[data-slice]").first().waitFor()
      const order = await detail.locator("tr[data-slice]").evaluateAll((rows) => rows.map((r) => [r.getAttribute("data-slice"), r.hasAttribute("data-hit")]))
      assert.deepEqual(order.slice(0, 3), [["youtube", true], ["google", true], ["anthropic-beta", false]], "the tags that hold it pinned first, then loaded tags")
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

  test("a domain past ASCII is tested by the name DNS has for it", async () => {
    seed([manualList("idn", "Local shops", "пример.рф\n例え.jp\n")])
    const { page, close } = await open("rulesets")
    try {
      await row(page, "idn").waitFor()
      await search(page).fill("WWW.Пример.рф")
      await until(async () => (await row(page, "idn").getAttribute("data-hit")) !== null, "the list that holds it lit")
      await search(page).fill("")
      await until(async () => (await row(page, "idn").getAttribute("data-hit")) === null, "no list lit with nothing asked")
      await search(page).fill("例え。jp")
      await until(async () => (await row(page, "idn").getAttribute("data-hit")) !== null, "the list that holds a name typed with 。 for its dot lit")
    } finally {
      await close()
    }
  })

  test("a bundle's detail lists its tags in a bounded frame with a neutral flag on frozen tags, hiding search count until typed", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await expand(page, "geosite", "geosite.dat")
      const detail = detailOf(page, "geosite")
      const rows = detail.locator("tr[data-slice]")
      await rows.first().waitFor()
      assert.equal(await detail.locator("[data-slot=trouble]").count(), 0, "no redundant trouble banner")
      assert.equal(await rows.first().getAttribute("data-slice"), "anthropic-beta")
      assert.match(await rows.first().innerText(), /Removed\s+14\s+Home\b/)
      assert.match(await detail.locator('tr[data-slice="youtube"]').innerText(), /412\s+Home\b/)
      assert.equal(new Set(await detail.locator("tr[data-slice] [data-slot=table-cell]:nth-child(2)").evaluateAll((cells) => cells.map((c) => c.firstElementChild.getBoundingClientRect().height))).size, 1, "a tag that skipped entries is no taller")
      await detail.locator('tr[data-slice="youtube"]').getByRole("button", { name: /^412/ }).click()
      const skipped = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Skipped" })
      assert.match(await skipped.innerText(), /^Domains\s+412\s+Skipped\s+4\s+Keywords and regex\s+4$/, "why its entries were skipped, and nothing of the reasons it had none of")
      await page.keyboard.press("Escape")
      assert.equal(await detail.locator('tr[data-slice="google"] [data-slot=dotted]').count(), 0, "a tag that skipped nothing is plain")
      assert.equal(await detail.locator("[data-slot=table-container]").evaluate((el) => getComputedStyle(el).overflowY), "auto", "the tags scroll in their own frame")
      assert.equal(await detail.getByText(/tags/).count(), 0, "no duplicate tag count when search is empty")
      await tagSearch(detail).fill("net")
      await until(async () => (await rows.count()) === 1, "netflix alone")
      await detail.getByText("1 of 6 tags", { exact: true }).waitFor()
      await tagSearch(detail).fill("")
      await detail.locator('tr[data-slice="anthropic-beta"]').getByRole("link", { name: "Home", exact: true }).click()
      await page.waitForURL(/\/routes\/home\?rule=h5$/)
    } finally {
      await close()
    }
  })

  test("a healthy feed's Refresh fires immediately; a failing feed's Refresh opens the Sources-style failure popover on click only (no hover peek)", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      const previous = daemon.list("geoip").fetch
      await row(page, "geoip").getByRole("button", { name: "Refresh geoip.dat, 2h ago" }).click()
      await until(() => requests("POST", "api/lists/geoip/refresh").length === 1, "a healthy feed refreshes immediately")
      const failing = row(page, "ads").getByRole("button", { name: "Refresh Ad feed, 3d ago, failing" })
      await failing.hover()
      await page.waitForTimeout(450)
      await until(() => daemon.list("geoip").fetch.checkedAt !== previous.checkedAt, "the check completes")
      const { outcome, checkedAt, workedAt, updatedAt } = daemon.list("geoip").fetch
      assert.equal(workedAt, checkedAt, "a successful refresh resets its age")
      assert.equal(updatedAt, previous.updatedAt, "the contents are unchanged")
      assert.equal(outcome, "unchanged")
      await row(page, "geoip").getByRole("button", { name: "Refresh geoip.dat, just now" }).waitFor()
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, "hovering failing Refresh opens no duplicate peek popover")
      assert.equal(requests("POST", "api/lists/ads/refresh").length, 0, "a hover refreshes nothing")
      await failing.click()
      const card = page.locator("[data-slot=popover-content]").filter({ has: page.getByRole("button", { name: "Retry", exact: true }) })
      await card.getByText("Timeout", { exact: true }).waitFor()
      assert.match(await card.getByText("Timeout", { exact: true }).getAttribute("class"), /text-warning/, "the card's reason in the same amber")
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 1, "only one failure popover opens")
      await card.getByText("Last worked", { exact: true }).waitFor()
      assert.equal(requests("POST", "api/lists/ads/refresh").length, 0, "clicking failing Refresh opens its card first")
      await card.getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => requests("POST", "api/lists/ads/refresh").length === 1, "Retry inside popover triggers refresh")
      await expand(page, "ads", "Ad feed")
      assert.equal(await detailOf(page, "ads").locator("[data-slot=trouble]").count(), 0, "no failing banner inside expanded detail")
      assert.equal(await detailOf(page, "ads").getByText(/skipped/i).count(), 0, "skipped lines aren't said in the detail")
      /* A single feed that skipped lines dots its count, whose card opens on click/tap only (no hover peek). */
      const count = cell(page, "ads", 0).getByRole("button", { name: /^48\.2k domains/ })
      assert.equal(await count.locator("[data-slot=dotted]").innerText(), "48.2k domains")
      await count.hover()
      await page.waitForTimeout(450)
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, "hovering dotted count opens no popover")
      await count.click()
      const facts = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Skipped" })
      assert.match(await facts.innerText(), /Domains\s+48,210\s+Skipped\s+31\s+IPv6\s+4\s+Keywords and regex\s+25\s+Invalid or unsupported\s+2$/)
      assert.equal(await cell(page, "geoip", 0).locator("[data-slot=dotted]").count(), 0, "a list that skipped nothing is plain")
    } finally {
      await close()
    }
  })

  test("Add takes pasted entries as a list of its own, which opens expanded on Rulesets", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await addButton(page).click()
      const dialog = page.getByRole("dialog", { name: "Add ruleset" })
      assert.equal((await dialog.getByRole("status").innerText()).trim(), "", "no redundant idle format sentence under URL or entries")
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

  test("Add over nothing marks the box alone, over entries it can't name their name, and Enter in the name adds them", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await addButton(page).click()
      const dialog = page.getByRole("dialog", { name: "Add ruleset" })
      const add = dialog.getByRole("button", { name: "Add", exact: true })
      const field = dialog.getByLabel("URL or entries")
      const name = dialog.getByLabel("Name")
      await pressOver(add, field)
      assert.deepEqual(await dialog.getByRole("alert").allInnerTexts(), ["Required"], "the name follows the box")
      await field.fill(JSON.stringify({ version: 3, rules: [{ domain_suffix: ["a.example"] }] }))
      assert.equal(await name.inputValue(), "")
      assert.deepEqual([await field.getAttribute("aria-invalid"), await name.getAttribute("aria-invalid")], [null, "true"], "what is still missing is marked")
      await pressOver(add, name)
      await field.fill("a.example")
      assert.deepEqual([await name.inputValue(), await dialog.getByRole("alert").count()], ["a.example", 0])
      await name.fill("Mine")
      await name.press("Enter")
      await dialog.waitFor({ state: "detached" })
      assert.equal(bodyOf(requests("PUT", "api/lists").at(-1)).name, "Mine")
    } finally {
      await close()
    }
  })

  test("Add reads a URL first and says what it holds; a URL a feed reads already opens that feed's row", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await addButton(page).click()
      const dialog = page.getByRole("dialog", { name: "Add ruleset" })
      await dialog.getByLabel("URL or entries").fill("https://cdn.example/rules/geosite.dat")
      await dialog.getByText("Already added as geosite.dat").waitFor()
      await dialog.getByRole("button", { name: "Open geosite.dat" }).click()
      await detailOf(page).locator("[data-slot=tags]").waitFor()
      assert.match(page.url(), /\?inspect=geosite$/)

      await addButton(page).click()
      await dialog.getByLabel("URL or entries").fill("https://lists.example/more-ads.txt")
      await dialog.getByText(/^Single ruleset · /).waitFor()
      assert.equal(await dialog.getByLabel("Name").inputValue(), "more-ads.txt")
      await dialog.getByLabel("URL or entries").fill("https://mirror.example/geo/geoip.dat")
      await dialog.getByText(/bundle · /).waitFor()
      await dialog.getByLabel("Name").fill("Mirror geoip")
      await dialog.getByRole("button", { name: "Add", exact: true }).click()
      await dialog.waitFor({ state: "detached" })
      const body = bodyOf(requests("PUT", "api/lists").at(-1))
      assert.deepEqual([body.kind, body.url, body.name], ["feed", "https://mirror.example/geo/geoip.dat", "Mirror geoip"])
      await until(async () => (await table(page).locator("tr[data-expanded]").allInnerTexts()).some((t) => t.includes("Mirror geoip")), "the bundle added opens expanded")
    } finally {
      await close()
    }
  })

  test("with no list, the page says so and offers Add", async () => {
    const { page, close } = await open("rulesets")
    try {
      await page.getByText("No rulesets").waitFor()
      await addButton(page).click()
      await page.getByRole("dialog", { name: "Add ruleset" }).waitFor()
    } finally {
      await close()
    }
  })

  test("below 40rem each list is a 2-row compact card (Name + count on Row 1, Used by + actions on Row 2, no mid-card divider), expanding in place on one unified ground, and nothing scrolls sideways", async () => {
    seed()
    const { page, close } = await open("rulesets", { width: 390, height: 844, touch: true })
    try {
      const cards = page.locator("[data-slot=lists-cards] > li")
      await cards.first().waitFor()
      assert.equal(await cards.count(), 6)
      assert.equal(await table(page).isVisible(), false)
      const work = page.locator('[data-slot=lists-cards] li[data-list="work"]')
      const usedLine = (card) => card.locator("[data-slot=used-by]")
      assert.equal(await shownWords(usedLine(work)), "Used by Home · Work", "Used by inline, its routes after it")
      const top = work.locator("> :first-child")
      assert.equal(await top.getByRole("button", { name: /^Delete / }).count(), 0, "actions stay on Row 2")
      assert.match(await top.innerText(), /18 entries/, "count sits right-aligned on Row 1 beside the name")
      const [topBox, countBox] = [await top.boundingBox(), await top.getByText("18 entries", { exact: true }).boundingBox()]
      assert.ok(topBox.x + topBox.width - (countBox.x + countBox.width) < 2, "count flush at Row 1's right edge")
      assert.equal(await work.locator("> .border-t").count(), 0, "no mid-card divider while collapsed")
      const workMeta = work.locator("[data-slot=card-meta]")
      const [metaBox, deleteBox] = [await workMeta.boundingBox(), await workMeta.getByRole("button", { name: "Delete Work tools" }).boundingBox()]
      assert.ok(metaBox.x + metaBox.width - (deleteBox.x + deleteBox.width) < 2, "Delete flush at Row 2's right edge")
      const roscom = page.locator('[data-slot=lists-cards] li[data-list="roscom"]')
      const roscomMeta = roscom.locator("[data-slot=card-meta]")
      const roscomMore = roscomMeta.locator("[data-slot=used-by-more]")
      await roscomMore.waitFor()
      assert.equal((await roscomMore.innerText()).trim(), "2", "narrow card Used by says how many routes where no name fits beside the actions")
      assert.ok((await roscomMeta.boundingBox()).height < 48, "collapsed Used by keeps Row 2 on a single line beside actions")
      assert.deepEqual(await roscomMeta.getByRole("button").evaluateAll((bs) => bs.filter((b) => b.getAttribute("data-slot") !== "used-by-more").map((b) => b.getAttribute("aria-label") ?? b.textContent)),
        ["Refresh RoscomVPN, 42m ago", "Create route from RoscomVPN", "Delete RoscomVPN"])
      await roscomMore.click()
      const usedPopover = page.getByRole("dialog", { name: "Used by 2" })
      await usedPopover.waitFor()
      assert.deepEqual(await usedPopover.getByRole("link").allInnerTexts(), ["Home", "Work"], "popover reveals every route link")
      await page.keyboard.press("Escape")
      await usedPopover.waitFor({ state: "detached" })
      assert.equal(await noSideScroll(page), true)
      /* A route link's hit area takes nothing of the name's controls above it. */
      const streaming = page.locator('[data-slot=lists-cards] li[data-list="streaming"]')
      await streaming.scrollIntoViewIfNeeded()
      const pencil = await streaming.getByRole("button", { name: "Rename Streaming" }).boundingBox()
      const held = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.getAttribute("aria-label") ?? null,
        { x: pencil.x + pencil.width / 2, y: pencil.y + pencil.height - 1 })
      assert.equal(held, "Rename Streaming", "the pencil's lower edge is its own")
      /* A list no route uses says nothing of it. */
      const unused = await cards.evaluateAll((lis) => lis.filter((li) => li.querySelector("[data-slot=used-by]") === null).map((li) => li.getAttribute("data-list")))
      for (const id of unused) assert.equal(await page.locator(`[data-slot=lists-cards] li[data-list="${id}"] a`).count(), 0, `${id} has no route link`)
      const closedBg = await roscom.evaluate((el) => getComputedStyle(el).backgroundColor)
      await roscom.getByRole("button", { name: "RoscomVPN", exact: true }).click()
      const detail = roscom.locator("[data-slot=list-detail]")
      await detail.locator('[data-slice="proxy:domains"]').waitFor()
      assert.equal(await roscom.locator("> .border-t").count(), 1, "single divider only above the expanded detail")
      assert.equal(await noSideScroll(page), true, "expanded, nothing past the screen's edge")
      const box = await detail.boundingBox()
      const card = await roscom.boundingBox()
      assert.ok(box.x >= card.x && box.x + box.width <= card.x + card.width + 0.5, "the detail inside its card")
      const [openBg, openEdge] = await roscom.evaluate((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).boxShadow])
      assert.ok(openBg !== closedBg && openEdge === "none", "an expanded card stands on one soft ground without an inset left stripe")
    } finally {
      await close()
    }
  })
})

describe("Used by adaptive single-line collapse", () => {
  test("names no route it would have to cut: where the first doesn't fit, it says how many there are", async () => {
    const routes = [["r0", "Living room television"], ["r1", "Office laptop"]].map(([id, name], i) => routeOf(id, name, { kind: "direct" }, [rule(`x${i}`, { kind: "direct" }, { refs: [{ source: "many", slice: "" }] })]))
    daemon.set(library([manualList("many", "Many")], routes))
    const { page, close } = await open("rulesets", { width: 320, touch: true, locale: "ru-RU" })
    try {
      const more = page.locator("[data-slot=lists-cards] [data-slot=used-by-more]")
      await until(async () => (await more.innerText()).trim() === "2", "how many routes use it")
      assert.equal(await more.getAttribute("aria-label"), "Используется (2): Living room television, Office laptop")
      await more.click()
      assert.deepEqual(await page.getByRole("dialog", { name: "Используется: 2" }).getByRole("link").allInnerTexts(), ["Living room television", "Office laptop"])
    } finally {
      await close()
    }
  })

  const NAMES = ["Home", "Living room television", "Office laptop", "Guests", "Kids tablet"]

  test("collapses overflowing routes into a single-line +N popover trigger with all links inside, at a phone's width and at 150% text", async () => {
    const routes = NAMES.map((name, i) => routeOf(`r${i}`, name, { kind: "direct" }, [rule(`x${i}`, { kind: "direct" }, { refs: [{ source: "many", slice: "" }] })]))
    daemon.set(library([manualList("many", "Many")], routes))
    for (const [scale, words] of [[1, /^Home\s*\+4$/], [1.5, /^5$/]]) {
      const { page, close } = await open("rulesets", { width: 360, height: 800, touch: true })
      try {
        if (scale !== 1) await page.addStyleTag({ content: `html { font-size: ${scale * 100}% }` })
        const card = page.locator('[data-slot=lists-cards] li[data-list="many"]')
        const more = card.locator("[data-slot=used-by-more]")
        await more.waitFor()
        assert.match((await more.innerText()).trim(), words, `${scale}: the names that fit, or how many there are`)
        assert.equal(await card.evaluate((li) => li.innerText.includes("·")), false, "dots stay CSS-drawn, not copyable text")
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${scale}: nothing past the screen's edge`)
        await more.click()
        const pop = page.getByRole("dialog", { name: `Used by ${NAMES.length}` })
        await pop.waitFor()
        assert.deepEqual(await pop.getByRole("link").allInnerTexts(), NAMES, `${scale}: popover lists every route`)
        await page.keyboard.press("Escape")
      } finally {
        await close()
      }
    }
  })
})

describe("a feed's table on a narrow or scrolled page", () => {
  /** geosite.dat's catalog with sixty more tags than it has, so its rows scroll. */
  const longCatalog = (page) => page.route((url) => url.pathname.endsWith("/lists/geosite/catalog"), async (route) => {
    const answer = await route.fetch()
    const body = await answer.json()
    const more = Array.from({ length: 60 }, (_, i) => ({ ...body.tags[0], name: `tag-${i}`, loaded: false, failure: null }))
    await route.fulfill({ response: answer, json: { ...body, tags: [...body.tags, ...more] } })
  })

  test("a bundle's header stays over its tags as they scroll, clear of a link the keys go back to", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await longCatalog(page)
      await expand(page, "geosite", "geosite.dat")
      const frame = detailOf(page, "geosite").locator("[data-slot=table-container]")
      await frame.locator("tr[data-slice=tag-9]").waitFor({ state: "attached" })
      const head = () => frame.evaluate((el) => {
        const box = el.querySelector("thead").getBoundingClientRect()
        return { over: Math.round(box.top - el.getBoundingClientRect().top), bottom: box.bottom, scrolled: el.scrollTop }
      })
      const links = frame.getByRole("link", { name: "Home", exact: true })
      await links.nth(1).focus()
      await frame.evaluate((el) => { el.scrollTop = 400 })
      const at = await head()
      assert.deepEqual([at.over, at.scrolled], [0, 400])
      await page.keyboard.press("Shift+Tab")
      const link = await until(async () => { const box = await links.first().boundingBox(); return (await head()).scrolled < 400 && box }, "the frame scrolls back to the first link")
      assert.ok(link.y >= (await head()).bottom, `the link stands clear of the header: ${link.y} < ${(await head()).bottom}`)
    } finally {
      await close()
    }
  })

  test("on a phone a tag's and a list's routes stand whole under its name, and nothing runs past the frame", async () => {
    seed()
    for (const [width, locale] of [[320, "en-US"], [320, "ru-RU"], [390, "ru-RU"]]) {
      const { page, close } = await open("rulesets", { width, touch: true, locale })
      try {
        for (const id of ["geosite", "roscom"]) {
          const card = page.locator(`[data-slot=lists-cards] li[data-list="${id}"]`)
          await card.locator("button[aria-expanded]").first().click()
          const frame = card.locator("[data-slot=table-container]")
          const uses = frame.locator("tr[data-slice] td:first-child [data-slot=used-by-fit], tr[data-slice] td:first-child [data-slot=use-run]")
          await uses.first().waitFor()
          assert.equal(await frame.locator("th").count(), 2, `${id} at ${width}px: the name and its entries`)
          assert.ok(await frame.evaluate((el) => el.scrollWidth <= el.clientWidth), `${id} at ${width}px, ${locale}`)
          assert.deepEqual(await uses.locator(".truncate").evaluateAll((all) => all.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent)), [])
        }
      } finally {
        await close()
      }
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
      assert.deepEqual(await detail.locator("th").allInnerTexts(), ["Ruleset", "Entries", "Used by"])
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
  test("a pasted list's entries hold a draft until Save (Model A: Discard and Save appear only once edited)", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await expand(page, "work", "Work tools")
      const detail = detailOf(page, "work")
      const field = detail.getByLabel("Entries", { exact: true })
      await until(async () => (await field.inputValue()).includes("slack.com"), "the stored text")
      assert.equal(await detail.getByRole("button", { name: "Save", exact: true }).count(), 0, "no Save at rest")
      assert.equal(await detail.getByRole("button", { name: "Discard", exact: true }).count(), 0, "no Discard at rest")
      await field.fill("slack.com\nzoom.us\n")
      await detail.getByText("2 entries").waitFor()
      await detail.getByRole("button", { name: "Discard", exact: true }).waitFor()
      await detail.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/lists/work").length === 1, "a save")
      const put = requests("PUT", "api/lists/work")[0]
      assert.deepEqual(bodyOf(put), { kind: "manual", name: "Work tools", text: "slack.com\nzoom.us\n" })
      assert.match(put.ifMatch ?? "", /^"\d+"$/)
      await until(async () => (await detail.getByRole("button", { name: "Save", exact: true }).count()) === 0, "the draft landed")
    } finally {
      await close()
    }
  })

  test("the pencil renames in the row at once, the text kept; Escape puts the name back; a duplicate is refused inside the field", async () => {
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
      const before = await row(page, "ads").boundingBox()
      await ads.fill("work tools")
      await row(page, "ads").getByText("In use", { exact: true }).waitFor()
      assert.deepEqual(await row(page, "ads").boundingBox(), before)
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

  /** A row's or card's name toggle and its pencil, at rest: their own boxes and their hit areas under a finger, and whether any
   * two overlap. */
  const nameControls = (scope) => scope.evaluate((el) => {
    const hit = (c) => {
      const b = c.getBoundingClientRect()
      const after = getComputedStyle(c, "::after")
      if (after.position !== "absolute" || after.content === "none") return { l: b.left, r: b.right, t: b.top, b: b.bottom }
      const [w, h] = [parseFloat(after.width), parseFloat(after.height)]
      const left = b.left + c.clientLeft + parseFloat(after.left)
      const top = b.top + b.height / 2 - h / 2
      return { l: Math.min(b.left, left), r: Math.max(b.right, left + w), t: Math.min(b.top, top), b: Math.max(b.bottom, top + h) }
    }
    const toggle = el.querySelector("button[aria-expanded]")
    const pencil = el.querySelector("[data-slot=name-edit] button")
    const [a, b] = [hit(toggle), hit(pencil)]
    const overlap = Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0.5 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0.5
    return { toggle: toggle.getAttribute("aria-label"), pencil: pencil.getAttribute("aria-label"), overlap, gap: Math.round(pencil.getBoundingClientRect().left - toggle.getBoundingClientRect().right) }
  })

  for (const [where, view] of [["the table", { width: 1280 }], ["a 390 px phone's cards", { width: 390, height: 844, touch: true }]]) {
    test(`in ${where} a press on a ruleset's name expands and collapses its row, and its pencil alone renames it in place`, async () => {
      seed()
      const { page, close } = await open("rulesets", view)
      try {
        const phone = view.touch === true
        const at = (id) => (phone ? page.locator(`[data-slot=lists-cards] li[data-list="${id}"]`) : row(page, id))
        const detail = (id) => (phone ? at(id).locator("[data-slot=list-detail]") : detailOf(page, id))
        const press = (locator) => (phone ? locator.tap() : locator.click())
        for (const [id, name] of [["geosite", "geosite.dat"], ["roscom", "RoscomVPN"]]) {
          const toggle = at(id).getByRole("button", { name, exact: true })
          await toggle.waitFor()
          assert.equal(await toggle.getByText(name, { exact: true }).isVisible(), true, `${name} stands inside its toggle`)
          const controls = await nameControls(at(id))
          assert.deepEqual([controls.toggle, controls.pencil, controls.overlap], [name, `Rename ${name}`, false], `${name}: the toggle and the pencil apart, ${controls.gap}px`)
          await press(toggle.getByText(name, { exact: true }))
          await detail(id).waitFor()
          assert.equal(await toggle.getAttribute("aria-expanded"), "true")
          assert.equal(await at(id).getByRole("textbox", { name: /^Name of / }).count(), 0, "a press on the name opens no rename")
          await press(toggle.getByText(name, { exact: true }))
          await detail(id).waitFor({ state: "detached" })
          assert.equal(await toggle.getAttribute("aria-expanded"), "false")
        }
        if (phone) {
          for (const id of ["geosite", "roscom"]) {
            const top = at(id).locator("> :first-child")
            assert.ok((await top.boundingBox()).height < 48, `${id}: Row 1 one line`)
            assert.ok((await at(id).locator("[data-slot=card-meta]").boundingBox()).height < 48, `${id}: Row 2 one line`)
          }
          assert.equal(await noSideScroll(page), true)
        }
        const toggle = at("geosite").getByRole("button", { name: "geosite.dat", exact: true })
        const before = await toggle.locator("svg").first().boundingBox()
        await press(at("geosite").getByRole("button", { name: "Rename geosite.dat", exact: true }))
        const field = at("geosite").getByRole("textbox", { name: "Name of geosite.dat" })
        await field.waitFor()
        assert.equal(await detail("geosite").count(), 0, "the pencil expands nothing")
        assert.equal(await toggle.getByText("geosite.dat", { exact: true }).isVisible(), false, "the field takes the name's place")
        const after = await toggle.locator("svg").first().boundingBox()
        assert.ok(Math.abs(after.x - before.x) < 0.5 && Math.abs(after.y - before.y) < 0.5, "the chevron stays where it was")
        await field.fill("geo-cn.dat")
        await press(page.getByRole("heading", { name: "Rulesets", level: 1 }))
        await until(async () => !(await field.evaluate((el) => el === document.activeElement)), "the keys leave the field")
        await page.waitForTimeout(300)
        assert.equal(await field.inputValue(), "geo-cn.dat", "a press away keeps the draft open")
        assert.equal(requests("PUT", "api/lists/geosite").length, 0, "nothing sent")
        await press(at("geosite").getByRole("button", { name: "Save name" }))
        await until(() => requests("PUT", "api/lists/geosite").length === 1, "Save name sends the rename")
        await at("geosite").getByRole("button", { name: "geo-cn.dat", exact: true }).waitFor()
        assert.equal(await detail("geosite").count(), 0, "a rename expands nothing")
        await page.reload()
        await at("geosite").getByRole("button", { name: "geo-cn.dat", exact: true }).waitFor()
        await at("geosite").getByRole("button", { name: "Rename geo-cn.dat", exact: true }).waitFor()
      } finally {
        await close()
      }
    })
  }

  test("a search for a ruleset's file name filters by it, testing nothing", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await row(page, "geosite").waitFor()
      await search(page).fill("geosite.dat")
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["geosite"]), "the bundle by its name")
      await page.waitForTimeout(700)
      assert.equal(requests("POST", "api/match").length, 0, "no test")
      assert.equal(await page.locator("[data-slot=test-note], [data-slot=name-filter-note]").count(), 0, "no verdict and no name-filter note")
      assert.equal(await page.getByRole("status", { name: "Testing" }).count(), 0, "no Testing spinner")
    } finally {
      await close()
    }
  })

  test("a destination that is also a ruleset's name filters by the name, saying so, and its Test runs the destination's test", async () => {
    seed([manualList("oisd", "oisd.nl", "ads.example\n")])
    const { page, close } = await open("rulesets")
    try {
      await row(page, "oisd").waitFor()
      await search(page).fill("oisd.nl")
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["oisd"]), "the ruleset by its name")
      const note = page.locator("[data-slot=name-filter-note]")
      await note.waitFor()
      assert.equal(await note.getAttribute("role"), "status")
      assert.equal((await note.innerText()).replace(/\s+/g, " ").trim(), "Filtered by name Test oisd.nl as domain")
      await page.waitForTimeout(700)
      assert.equal(requests("POST", "api/match").length, 0, "no test of its own")
      assert.equal(await page.locator("[data-slot=test-note]").count(), 0)
      await note.getByRole("button", { name: "Test oisd.nl as domain" }).click()
      await until(() => requests("POST", "api/match").some((r) => bodyOf(r).query === "oisd.nl"), "the button tests the destination")
      await page.locator("[data-slot=test-note]").waitFor()
      assert.match(await page.locator("[data-slot=test-note]").innerText(), /rulesets? match(es)? oisd\.nl$|^No ruleset matches oisd\.nl$/)
      assert.equal(await note.count(), 0, "the verdict stands in the note's place")
      assert.equal(await search(page).evaluate((el) => el === document.activeElement), true, "the keys back in the search")
      await page.getByRole("button", { name: "Filter by name" }).click()
      await note.waitFor()
      assert.equal(await page.locator("[data-slot=test-note]").count(), 0, "Filter by name ends the test")
      assert.equal((await note.innerText()).replace(/\s+/g, " ").trim(), "Filtered by name Test oisd.nl as domain")
      await until(async () => JSON.stringify(await shownIds(page)) === JSON.stringify(["oisd"]), "the ruleset by its name again")
      assert.equal(await search(page).inputValue(), "oisd.nl", "the search kept")
      assert.equal(await search(page).evaluate((el) => el === document.activeElement), true, "the keys back in the search")
      await search(page).fill("oisd.n")
      await search(page).fill("oisd.nl")
      await note.waitFor()
      assert.equal(await page.locator("[data-slot=test-note]").count(), 0, "an edit of the search ends the test")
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

  test("expanding another row keeps a dirty draft intact; collapsing a dirty row or leaving asks first", async () => {
    seed()
    const { page, close } = await open("rulesets")
    try {
      await expand(page, "work", "Work tools")
      const field = detailOf(page, "work").getByLabel("Entries", { exact: true })
      await until(async () => (await field.inputValue()).includes("slack.com"), "the stored text")
      await field.fill("slack.com\n")
      /* Expanding another row keeps Work tools open with its draft intact (no prompt). */
      await nameOf(page, "streaming", "Streaming").click()
      await detailOf(page, "streaming").waitFor()
      assert.equal(await page.getByRole("alertdialog").count(), 0)
      assert.equal(await field.inputValue(), "slack.com\n", "draft kept while another row expands")

      /* Collapsing the clean row leaves Work tools' draft open. */
      await nameOf(page, "streaming", "Streaming").click()
      await detailOf(page, "streaming").waitFor({ state: "detached" })
      assert.match(page.url(), /\?inspect=work$/, "kept")
      assert.equal(await field.inputValue(), "slack.com\n")

      const ask = page.getByRole("alertdialog", { name: "Discard changes to Work tools?" })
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

      /* A search that would hide the row keeps it while it holds a draft. */
      await search(page).fill("geo")
      await until(async () => (await shownIds(page)).includes("geosite"), "the search's rows")
      assert.deepEqual((await shownIds(page)).includes("work"), true, "the held row stays")
      assert.equal(await field.inputValue(), "slack.com\n", "its draft kept")
      await search(page).fill("")

      await nameOf(page, "work", "Work tools").click()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await until(() => field.evaluate((e) => e === document.activeElement), "Keep editing returns to the ruleset's entries")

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
      assert.match(await dialog.getByRole("region", { name: "Used by" }).innerText(), /Remove it from each rule before deleting\. Each change saves immediately/)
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
      await detailOf(page).locator("tr[data-slice]").first().waitFor()
      daemon.changeList("geoip", null)
      await row(page, "geoip").waitFor({ state: "detached" })
      assert.equal(await table(page).locator("[data-slot=list-detail-row]").count(), 0)
    } finally {
      await close()
    }
  })

  test("expanding and collapsing the last ruleset row causes zero vertical row shift", async () => {
    seed()
    const { page, close } = await open("rulesets", { width: 1280 })
    try {
      const last = table(page).locator("tbody tr[data-list]").last()
      const toggle = last.locator("button[aria-expanded]")
      await toggle.waitFor()
      const before = await last.boundingBox()
      const overflowBefore = await table(page).locator("[data-slot=table-container]").evaluate((el) => el.scrollHeight - el.clientHeight)
      assert.equal(overflowBefore, 0, "table container has zero vertical overflow (no inner scrollbar)")
      await toggle.click()
      await detailOf(page).waitFor()
      const expanded = await last.boundingBox()
      assert.equal(Math.round(expanded.y), Math.round(before.y), "last row y stays fixed when expanded")
      assert.equal(Math.round(expanded.height), Math.round(before.height), "last row height stays fixed when expanded")
      const overflowExpanded = await table(page).locator("[data-slot=table-container]").evaluate((el) => el.scrollHeight - el.clientHeight)
      assert.equal(overflowExpanded, 0, "expanded table container keeps zero vertical overflow")
      await toggle.click()
      await detailOf(page).waitFor({ state: "detached" })
      const collapsed = await last.boundingBox()
      assert.equal(Math.round(collapsed.y), Math.round(before.y), "last row y stays fixed when collapsed")
      assert.equal(Math.round(collapsed.height), Math.round(before.height), "last row height stays fixed when collapsed")
    } finally {
      await close()
    }
  })
})
