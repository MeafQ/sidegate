// The page end to end against the fake daemon: rule sources and their lists in Rule lists' outline, each bundle's and profile's on its
// rail, the destination test pinned over them, the docked list inspector that reads and acts on them, the dialogs that edit and add them, a routing profile's one import ending, and the split
// route editor's list picker.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { PROFILE, pickedList, remoteRuleList, ruleList, ruleSource, ruleView, seedRules, slotView, splitRouteView } from "./fake-daemon.mjs"
import { BASE, daemon, nav, open, opened, requests, servePage, toneOf, until } from "./page-harness.mjs"

servePage()

const GEO_URL = "https://cdn.example/v2fly/geosite.dat"
const PROFILE_URL = "https://lists.example/roscomvpn.json"
const GEO = ruleSource("geo", "geosite.dat", { url: GEO_URL, holds: { kind: "bundle", bundleKind: "geosite" } })
const STREAMING = pickedList("streaming", "Streaming", "geo", { kind: "tags", tags: ["netflix", "youtube"] }, { entries: 521 })
const ROSCOM = ruleSource("roscom", "RoscomVPN", { url: PROFILE_URL, holds: { kind: "profile", profileName: "RoscomVPN", order: ["block", "proxy", "direct"], defaultExit: "proxy" } })
const BLOCK = pickedList("p-block", "RoscomVPN · Block sites", "roscom", { kind: "bucket", bucket: "BlockSites" }, { entries: 743 })
const PROXY = pickedList("p-proxy", "RoscomVPN · Proxy sites", "roscom", { kind: "bucket", bucket: "ProxySites" }, { entries: 1210, state: { addedAt: new Date().toISOString() } })
const DIRECT_IP = pickedList("p-dip", "RoscomVPN · Direct IPs", "roscom", { kind: "bucket", bucket: "DirectIp" }, { entries: 0, ipCount: 36_912 })
const US = ruleList("us", "US streaming", "video.example\n1.1.1.1/32\n")
const COMMUNITY = remoteRuleList("community", "Community", { entries: 1500 })
const seed = (...items) => daemon.set(seedRules(...items))
const bundle = (...lists) => ({ source: GEO, lists: lists.length > 0 ? lists : [STREAMING] })
const profile = (...lists) => ({ source: ROSCOM, lists: lists.length > 0 ? lists : [BLOCK, PROXY, DIRECT_IP] })
/** The width the inspector stands docked at, beside the page. */
const WIDE = 1440

const main = (page) => page.locator("[data-slot=main]")
const library = (page) => page.locator("[data-slot=inspected]")
const inspector = (page) => page.getByRole("complementary", { name: "List inspector" })
const listRow = (page, name) => library(page).locator("li[data-list]").filter({ hasText: name })
/** A bundle's or a profile's lists, on the rail under its row, by its name. */
const rail = (page, name) => library(page).getByRole("list", { name, exact: true })
/** A bundle's or a profile's own row, which opens it. */
const sourceRow = (page, name) => library(page).locator(":is(li[data-entry=bundle], li[data-entry=profile]) > a").filter({ hasText: name })
/** The outline's pinned Test a destination row. */
const testRow = (page) => library(page).locator("[data-slot=pinned-test] a")
const statusOf = (scope) => scope.getByRole("status").first()
const tags = (scope) => scope.getByRole("group", { name: "Tags", exact: true })
const tagBox = (scope, name) => tags(scope).getByRole("checkbox", { name: new RegExp(`^${name}\\b`) })
const sent = (method, path, n = -1) => JSON.parse(requests(method, path).at(n).body)
const ruleAt = (page, n) => main(page).getByRole("listitem", { name: `Rule ${n}`, exact: true })
const listOfRule = (page, n) => ruleAt(page, n).getByRole("combobox", { name: `Rule list of rule ${n}` })
const exitOfRule = (page, n) => ruleAt(page, n).getByRole("combobox", { name: `Exit of rule ${n}` })
const optionValues = (menu) => menu.locator("[cmdk-item]").evaluateAll((items) => items.map((i) => i.dataset.value))
/** The profile a new split route opened of, by its address: undefined off a new split route's page. */
const fromProfileOf = (page) => {
  const at = new URL(page.url())
  return at.pathname === `${BASE}split-route/new` ? at.searchParams.get("fromProfile") : undefined
}
/** A dialog open over the page, by its title. */
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true })
/** Opens Add rule list's dialog from Rule lists' outline, or its empty state. */
const openAdd = async (page) => {
  await library(page).getByRole("button", { name: "Add rule list" }).click()
  const add = dialog(page, "Add rule list")
  await add.waitFor()
  return add
}
/** The page's two columns, the page's and the inspector's, as wide as they stand. */
const columns = (page) => page.evaluate(() => [document.querySelector("[data-slot=inspected]"), document.querySelector("[data-slot=inspector]")].map((el) => Math.round(el?.getBoundingClientRect().width ?? 0)))
const overflows = (page) => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
/** Shows a list of Rule lists in the inspector, by its row. */
const inspect = async (page, name, heading = name) => {
  await listRow(page, name).getByRole("link").first().click()
  await inspector(page).getByRole("heading", { name: heading, exact: true }).waitFor()
  return inspector(page)
}
/** Aurora, a VPN subscription fetched from aurora.example, whose provider writes its token in the path. */
const seedAuroraHost = () => {
  const aurora = daemon.source("aurora")
  daemon.set({ sources: new Map([["aurora", { ...aurora, origin: { ...aurora.origin, host: "aurora.example" } }]]) })
}

/** Apple TV on split route `sr-tv` ("Home"), beside EU, its rules on the lists seeded. */
const seedSplit = (rules) => {
  const sr = splitRouteView("sr-tv", 1, { name: "Home", default: { kind: "direct" }, rules: rules.map(({ id, list, exit }) => ({ id, list, exit })) }, ["tv"])
  const splits = new Map([["sr-tv", sr]])
  const tv = { ...slotView("tv", 1, { name: "Apple TV", exit: { kind: "split", split: "sr-tv" }, default: { kind: "direct" }, rules }, splits), createdAt: new Date(Date.now() + 60_000).toISOString() }
  daemon.set({ splitRoutes: splits, slots: new Map([["eu", daemon.slot("eu")], ["tv", tv]]) })
}

describe("Rule lists' outline", () => {
  test("standalone lists are one group and bundles and profiles another, each source's lists always on its rail, short, every row's second line its trouble alone, and a search keeps a source's row over the lists it finds", async () => {
    seed(US, COMMUNITY, bundle(), profile())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const outline = library(page).getByRole("navigation", { name: "Rule lists" })
      const plain = outline.getByRole("group", { name: "Standalone lists", exact: true })
      await plain.locator("li[data-list]").first().waitFor()
      assert.deepEqual(await plain.locator("li[data-list]").evaluateAll((all) => all.map((li) => li.dataset.list)), ["community", "us"], "by name")
      await outline.getByRole("group", { name: "Bundles & profiles", exact: true }).waitFor()
      await sourceRow(page, "geosite.dat").getByText("Bundle", { exact: true }).waitFor()
      assert.equal(await sourceRow(page, "geosite.dat").getByText("cdn.example/v2fly/geosite.dat").count(), 0, "a source's address is its pane's to say")
      assert.equal(await sourceRow(page, "geosite.dat").locator("[data-slot=item-description]").count(), 0, "a well source has no second line")
      assert.equal(await listRow(page, "US streaming").getByText("Manual", { exact: true }).count(), 0, "nor a well list: what it is is the pane's")
      assert.equal(await rail(page, "geosite.dat").locator("li[data-list]").count(), 1, "a bundle's list stands under it with no fold")
      const roscom = rail(page, "RoscomVPN")
      await sourceRow(page, "RoscomVPN").getByText("Profile", { exact: true }).waitFor()
      assert.equal(await library(page).getByText(/Block → Proxy → Direct/).count(), 0, "the routing order is the profile's pane's to say")
      assert.deepEqual(await roscom.locator("li[data-list] [data-slot=item-title] > .truncate").allInnerTexts(), ["Block sites", "Proxy sites", "Direct IPs"], "a profile's lists short, in the order they match")
      await roscom.locator("li[data-list]").filter({ hasText: "Proxy sites" }).getByText("New", { exact: true }).waitFor()
      const search = library(page).getByRole("textbox", { name: "Search rule lists" })
      await search.fill("stream")
      await until(async () => (await library(page).locator("li[data-list]").count()) === 2, "US streaming and Streaming")
      assert.equal(await rail(page, "RoscomVPN").count(), 0, "a profile none of whose lists match goes")
      await rail(page, "geosite.dat").locator("li[data-list]").filter({ hasText: "Streaming" }).waitFor()
      await search.fill("youtube")
      await until(async () => (await library(page).locator("li[data-list]").count()) === 1, "a bundle list by its tag")
      await rail(page, "geosite.dat").locator("li[data-list]").filter({ hasText: "Streaming" }).waitFor()
      await search.fill("direct ips")
      await until(async () => (await library(page).locator("li[data-list]").count()) === 1, "a profile list by its bucket")
      await rail(page, "RoscomVPN").locator("li[data-list]").filter({ hasText: "Direct IPs" }).waitFor()
      await search.fill("nothing at all")
      await library(page).getByText("No match", { exact: true }).waitFor()
      assert.equal(await inspector(page).getByRole("heading").count() > 0, true, "the inspector stays as it was beside No match")
      await library(page).getByRole("button", { name: "Clear", exact: true }).click()
      assert.equal(await search.inputValue(), "")
      assert.equal(await search.evaluate((el) => el === document.activeElement), true, "Clear gives the keys to Search")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false)
    } finally {
      await close()
    }
  })

  test("the inspector opens docked on the first entry in trouble, a header shows its source, and Needs attention keeps only what is in trouble", async () => {
    seed(US, COMMUNITY, bundle({ ...STREAMING, state: { ...STREAMING.state, failureCode: "missing_tag", missingTags: ["youtube"] } }), profile())
    daemon.fetchedSource("community", { failureCode: "timeout" })
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const insp = inspector(page)
      await insp.getByRole("heading", { name: "Community", exact: true }).waitFor()
      assert.equal(new URL(page.url()).search, "", "the docked default writes nothing to the address")
      await insp.getByText("Refresh failing: Timeout", { exact: true }).waitFor()
      await sourceRow(page, "geosite.dat").click()
      await insp.getByRole("heading", { name: "geosite.dat", exact: true }).waitFor()
      assert.match(page.url(), /inspect=source%3Ageo|inspect=source:geo/)
      await insp.getByRole("button", { name: "Settings", exact: true }).waitFor()
      await insp.getByRole("button", { name: "Add list" }).waitFor()
      await insp.getByText("cdn.example/v2fly/geosite.dat", { exact: true }).waitFor()
      assert.deepEqual(await insp.locator("li button [data-slot=item-title] .truncate").allInnerTexts(), ["Streaming"], "the bundle's pane lists its lists, as beside a split route")
      const attention = library(page).getByRole("button", { name: "Needs attention (2)" })
      await attention.click()
      assert.equal(await attention.getAttribute("aria-pressed"), "true")
      await until(async () => (await library(page).locator("li[data-list]").count()) === 2, "Community and Streaming")
      assert.equal(await listRow(page, "US streaming").count(), 0)
      assert.equal(await rail(page, "RoscomVPN").count(), 0)
      await attention.click()
      await listRow(page, "US streaming").waitFor()
    } finally {
      await close()
    }
  })

  test("a bundle's Add list opens Add rule list on its tags, read by the bundle's id, needs a list name, and makes its list", async () => {
    seed(bundle())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await sourceRow(page, "geosite.dat").click()
      await inspector(page).getByRole("button", { name: "Add list" }).click()
      const add = dialog(page, "Add list to geosite.dat")
      await add.waitFor()
      assert.doesNotMatch(page.url(), /inspect=new|into=/, "the address says nothing of a dialog")
      await tagBox(add, "google").click()
      const listName = add.getByRole("textbox", { name: "List name" })
      assert.equal(await listName.inputValue(), "Google")
      assert.deepEqual(sent("POST", "api/rule-sources/inspect"), { sourceId: "geo" }, "read by its id, its URL never sent")
      const press = add.getByRole("button", { name: "Add list", exact: true })
      await listName.fill("")
      await add.getByText("Required", { exact: true }).waitFor()
      assert.equal(await press.isDisabled(), true, "a blank list name goes no further")
      await listName.fill("Google")
      await press.click()
      await add.waitFor({ state: "detached" })
      await inspector(page).getByRole("heading", { name: "Google", exact: true }).waitFor()
      assert.deepEqual(sent("PUT", "api/rule-lists"), { name: "Google", origin: { kind: "from", sourceId: "geo", pick: { kind: "tags", tags: ["google"] } } })
      await rail(page, "geosite.dat").locator("li[data-list]").filter({ hasText: "Google" }).waitFor()
    } finally {
      await close()
    }
  })

  test("a bundle list its bundle lacks a tag of says so, and Remove missing tag opens Change tags with it taken off, ready to save", async () => {
    seed(bundle({ ...STREAMING, state: { ...STREAMING.state, failureCode: "missing_tag", missingTags: ["youtube"] } }))
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await listRow(page, "Streaming").getByText("Missing tag: youtube", { exact: true }).waitFor()
      const insp = await inspect(page, "Streaming")
      await insp.locator("[data-slot=trouble]").getByText("Missing tag: youtube").waitFor()
      await insp.getByRole("list", { name: "Tags" }).locator("li[data-missing]").getByText("youtube").waitFor()
      await insp.getByRole("button", { name: "Remove missing tag" }).click()
      const tagsDialog = dialog(page, "Change tags")
      await tagBox(tagsDialog, "netflix").waitFor()
      assert.equal(await tagBox(tagsDialog, "youtube").getAttribute("aria-checked"), "false", "the missing tag taken off already")
      const save = tagsDialog.getByRole("button", { name: "Save list", exact: true })
      assert.equal(await save.isEnabled(), true, "ready to save")
      await save.click()
      await tagsDialog.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-lists/streaming"), { name: "Streaming", origin: { kind: "from", sourceId: "geo", pick: { kind: "tags", tags: ["netflix"] } } })
    } finally {
      await close()
    }
  })

  /** What a Retry is while its read is out: its line up, the spinner its one mark, and the keys on it. */
  const retryShape = (retry) => retry.evaluate((el) => ({
    width: el.getBoundingClientRect().width, svgs: [...el.querySelectorAll("svg")].map((s) => s.dataset.slot ?? "icon"), busy: el.getAttribute("aria-busy"),
    held: el.getAttribute("aria-disabled"), focused: el === document.activeElement,
  }))
  /** The next request to `url` held at the daemon's door until `release`. */
  const holdNext = async (page, url) => {
    let release
    const released = new Promise((r) => { release = r })
    await page.route(url, async (r) => { await released; await r.continue().catch(() => {}) }, { times: 1 })
    return () => release()
  }

  test("a bundle's tags that couldn't be read keep the failure up while its Retry is out, the Retry spinning and keeping the keys, until the tags are read", async () => {
    seed(bundle())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await page.route("**/api/rule-sources/inspect", (r) => r.fulfill({ status: 503, contentType: "text/plain", body: "busy" }), { times: 1 })
      await sourceRow(page, "geosite.dat").click()
      await inspector(page).getByRole("button", { name: "Add list" }).click()
      const add = dialog(page, "Add list to geosite.dat")
      const failure = add.getByRole("alert").filter({ hasText: /^Couldn't read the URL: / })
      await failure.waitFor()
      await add.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
      const retry = failure.getByRole("button", { name: "Retry", exact: true })
      const idle = await retryShape(retry)
      const release = await holdNext(page, "**/api/rule-sources/inspect")
      await retry.focus()
      await page.keyboard.press("Enter")
      await until(async () => (await retry.getAttribute("aria-busy")) === "true", "the retry out")
      assert.deepEqual(await retryShape(retry), { ...idle, svgs: ["spinner"], busy: "true", held: "true", focused: true }, "the failure stays, its Retry spinning as wide, the keys on it")
      assert.equal(await add.getByText("Inspecting…", { exact: true }).count(), 0, "no Inspecting… in its place")
      release()
      await tagBox(add, "google").waitFor()
      assert.equal(await failure.count(), 0, "the tags read, the failure gone")
      assert.equal(requests("POST", "api/rule-sources/inspect").length, 1, "the Retry's one read reached the daemon")
    } finally {
      await close()
    }
  })

  test("a pasted list's entries that couldn't be read keep the failure up while its Retry is out, with no skeleton, until the entries are read", async () => {
    seed(US)
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await page.route("**/api/rule-lists/us/text", (r) => r.fulfill({ status: 503, contentType: "text/plain", body: "busy" }), { times: 1 })
      const insp = await inspect(page, "US streaming")
      const failure = insp.locator("[data-read-failed]")
      await failure.getByText("HTTP 503", { exact: true }).waitFor()
      const retry = failure.getByRole("button", { name: "Retry", exact: true })
      const idle = await retryShape(retry)
      const release = await holdNext(page, "**/api/rule-lists/us/text")
      await retry.click()
      await until(async () => (await retry.getAttribute("aria-busy")) === "true", "the retry out")
      assert.deepEqual(await retryShape(retry), { ...idle, svgs: ["spinner"], busy: "true", held: "true", focused: true }, "the failure stays, its Retry spinning as wide")
      assert.equal(await insp.getByRole("status", { name: "Loading entries…" }).count(), 0, "no skeleton in its place")
      release()
      const preview = insp.locator("[data-slot=entries-preview] pre")
      await until(async () => (await preview.innerText().catch(() => "")) === "video.example\n1.1.1.1/32", "the list's entries")
      assert.equal(await failure.count(), 0)
    } finally {
      await close()
    }
  })

  test("a profile's list it no longer holds says so and names the route its rule is in, and has no Delete of its own", async () => {
    seed(US, profile(BLOCK, { ...PROXY, state: { ...PROXY.state, addedAt: null, removedUpstream: true } }, DIRECT_IP))
    seedSplit([ruleView("r1", "p-proxy", { kind: "block" })])
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await listRow(page, "Proxy sites").getByText("Removed upstream", { exact: true }).waitFor()
      const insp = await inspect(page, "Proxy sites", "RoscomVPN · Proxy sites")
      await insp.locator("[data-slot=trouble]").getByText(/RoscomVPN no longer has this list/).waitFor()
      await insp.locator("[data-slot=used-by-route]").getByRole("link", { name: "Home" }).waitFor()
      await insp.getByText("Profile list · RoscomVPN", { exact: true }).waitFor()
      assert.equal(await insp.getByRole("button", { name: /^Delete/ }).count(), 0, "a profile's list goes only as its bucket does")
      await insp.locator("[data-slot=used-by-route]").getByRole("link", { name: "Home" }).click()
      await page.waitForURL(/\/split-routes\/sr-tv\?inspect=p-proxy/)
      await insp.getByRole("button", { name: "Remove rule" }).waitFor()
    } finally {
      await close()
    }
  })

  test("the last list of a bundle takes the bundle with it, and its delete says so and names the bundle's revision", async () => {
    seed(bundle())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const insp = await inspect(page, "Streaming")
      await insp.getByRole("button", { name: "Delete Streaming", exact: true }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete Streaming?" })
      await doomed.getByText(/geosite\.dat/).first().waitFor()
      await doomed.getByRole("button", { name: "Delete", exact: true }).click()
      await doomed.waitFor({ state: "detached" })
      const [gone] = requests("DELETE", "api/rule-lists/streaming")
      assert.deepEqual([gone.search, gone.status], ["?sourceRevision=1", 200], "the bundle's revision named")
      await library(page).getByText("No rule lists", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("a profile's pane offers Create split route, which opens a new split route of it, and while it has no list to match on says why, its button keeping the keys", async () => {
    seed(profile())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      assert.equal(new URL(page.url()).search, "", "nothing asked yet")
      await sourceRow(page, "RoscomVPN").click()
      await until(() => /inspect=source(%3A|:)roscom/.test(page.url()), "the press asks for the profile")
      const pane = inspector(page)
      await pane.getByRole("heading", { name: "RoscomVPN", exact: true }).waitFor()
      assert.match(await pane.innerText(), /Order\s+Block → Proxy → Direct\s+Everything else\s+Proxy/, "the profile's pane says its routing order")
      assert.equal(await pane.getByText("Ignored fields").count(), 0, "and nothing of fields it ignores")
      assert.equal(requests("POST", "api/rule-sources/inspect").length, 0, "nor reads the profile for them")
      assert.equal(await library(page).getByRole("button", { name: "Create split route" }).count(), 0, "the outline's rows only open")
      await pane.getByRole("button", { name: "Create split route" }).click()
      await until(() => fromProfileOf(page) === "roscom", "a new split route of the profile opens")
      await main(page).getByRole("textbox", { name: "Name of RoscomVPN" }).waitFor()
    } finally {
      await close()
    }
    seed(profile({ ...BLOCK, domainCount: 0 }, { ...PROXY, state: { ...PROXY.state, removedUpstream: true } }))
    const again = await open("rule-lists?inspect=source:roscom", { width: WIDE })
    try {
      const make = inspector(again.page).getByRole("button", { name: "Create split route" })
      await make.waitFor()
      assert.equal(await make.isDisabled(), true)
      assert.equal(await make.getAttribute("aria-describedby") !== null, true)
      const why = await make.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby"))?.textContent)
      assert.equal(why, "No lists in this profile have entries yet", "its reason is said, and named its description")
      await inspector(again.page).getByText("No lists in this profile have entries yet", { exact: true }).waitFor()
      await make.focus()
      assert.equal(await make.evaluate((el) => el === document.activeElement), true, "it keeps the keys, so its reason is read out")
      await again.page.keyboard.press("Enter")
      assert.equal(fromProfileOf(again.page), undefined, "and a press goes nowhere")
    } finally {
      await again.close()
    }
  })

  test("the inspector holds no draft: Edit entries edits in its dialog, which asks before a dirty close and closes as its Save lands", async () => {
    seed(US, COMMUNITY)
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const insp = await inspect(page, "US streaming")
      await insp.getByRole("button", { name: "Edit", exact: true }).click()
      const edit = dialog(page, "Edit entries")
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("video.example\nmusic.example\n")
      await page.keyboard.press("Escape")
      const ask = page.getByRole("alertdialog", { name: /^Discard changes/ })
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.equal(await text.inputValue(), "video.example\nmusic.example\n", "kept as typed")
      await edit.getByRole("button", { name: "Save list", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.equal(daemon.ruleList("us").text, "video.example\nmusic.example\n")
      await listRow(page, "Community").getByRole("link").first().click()
      await insp.getByRole("heading", { name: "Community", exact: true }).waitFor()
      assert.equal(await page.getByRole("alertdialog").count(), 0, "moving the inspector asks nothing")
    } finally {
      await close()
    }
  })

  test("at 390px a bundle's row keeps its name and its list's trouble readable, every row is 44px with its ›, a list's row pushes the inspector, and Back returns", async () => {
    seed(bundle({ ...STREAMING, state: { ...STREAMING.state, failureCode: "missing_tag", missingTags: ["youtube"] } }))
    const { page, close } = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      const nameBox = await sourceRow(page, "geosite.dat").locator('[title="geosite.dat"]').boundingBox()
      assert.ok(nameBox && nameBox.width >= 50, `bundle name stays readable at 390px (got ${nameBox?.width})`)
      await listRow(page, "Streaming").getByText("Missing tag: youtube", { exact: true }).waitFor()
      const heights = await library(page).locator("[data-slot=item]").evaluateAll((rows) => rows.map((r) => r.getBoundingClientRect().height))
      assert.ok(heights.length > 0 && heights.every((h) => h >= 44), `every row is 44 px tall under a finger: ${heights}`)
      const chevrons = await library(page).locator("a[data-slot=item]").evaluateAll((rows) => rows.map((r) => [...r.querySelectorAll("svg.lucide-chevron-right")].some((s) => s.getBoundingClientRect().width > 0)))
      assert.ok(chevrons.length > 0 && chevrons.every(Boolean), `every row that pushes says so with its ›: ${chevrons}`)
      assert.equal(await inspector(page).isVisible(), false, "nothing pushed yet")
      await listRow(page, "Streaming").getByRole("link").first().click()
      await inspector(page).getByRole("heading", { name: "Streaming", exact: true }).waitFor()
      await until(async () => !(await library(page).isVisible()), "the inspector over the list")
      await page.goBack()
      await library(page).waitFor()
      assert.equal(await inspector(page).isVisible(), false)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false)
    } finally {
      await close()
    }
  })

  test("Escape closes the pushed inspector, the keys back on its row, and a dialog under a finger opens with no keyboard", async () => {
    seed(US, COMMUNITY)
    const { page, close } = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      const rowBtn = listRow(page, "US streaming").getByRole("link").first()
      await rowBtn.click()
      await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
      await page.keyboard.press("Escape")
      await library(page).waitFor()
      assert.doesNotMatch(page.url(), /inspect=/, "Escape clears ?inspect=")
      assert.equal(await inspector(page).isVisible(), false)
      await until(async () => page.evaluate(() => document.activeElement?.closest("li[data-list]")?.textContent?.includes("US streaming") ?? false), "focus returns to the row")
      await rowBtn.click()
      await inspector(page).getByRole("button", { name: "Edit", exact: true }).click()
      const edit = dialog(page, "Edit entries")
      await edit.getByRole("textbox", { name: "Entries" }).waitFor()
      await until(() => page.evaluate(() => document.activeElement?.getAttribute("role") === "dialog"), "the dialog itself has the keys, so no keyboard comes up")
      assert.equal(await overflows(page), false)
    } finally {
      await close()
    }
  })

  test("Add rule list lands the keys in its box under a mouse, Escape closes it clean, and a typed draft asks first", async () => {
    seed(US)
    const { page, close } = await open("rule-lists", { width: 1280, height: 800 })
    try {
      const addButton = library(page).getByRole("button", { name: "Add rule list" })
      let add = await openAdd(page)
      const text = add.getByRole("textbox", { name: "URL or entries" })
      await until(async () => text.evaluate((el) => el === document.activeElement), "the box takes the keys")
      await page.keyboard.press("Escape")
      await add.waitFor({ state: "detached" })
      await until(async () => addButton.evaluate((el) => el === document.activeElement), "Add rule list takes the keys again")
      add = await openAdd(page)
      await page.keyboard.type("video.example")
      assert.equal(await text.inputValue(), "video.example", "typing goes into the box")
      await add.getByText(/^\d+(\.\d)?k? of 500k entries$/).waitFor()
      await page.keyboard.press("Escape")
      await page.getByRole("alertdialog", { name: /^Discard changes/ }).getByRole("button", { name: "Discard" }).click()
      await add.waitFor({ state: "detached" })
    } finally {
      await close()
    }
    const phone = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      seed(US)
      await openAdd(phone.page)
      await until(() => phone.page.evaluate(() => document.activeElement?.getAttribute("role") === "dialog"), "the dialog takes the keys, so no keyboard comes up")
    } finally {
      await phone.close()
    }
  })

  test("a 503 on Edit entries' Save says Server error (HTTP 503) with its Retry inside the dialog alone, and the Retry saves", async () => {
    seed(US, COMMUNITY)
    const { page, close } = await open("rule-lists", { width: WIDE, clock: true })
    try {
      const insp = await inspect(page, "US streaming")
      await insp.getByRole("button", { name: "Edit", exact: true }).click()
      const edit = dialog(page, "Edit entries")
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("video.example\nmusic.example\n")
      const failing = (r) => (r.request().method() === "PUT" ? r.fulfill({ status: 503, contentType: "text/plain", body: "busy" }) : r.continue())
      await page.route("**/api/rule-lists/us", failing)
      await edit.getByRole("button", { name: "Save list", exact: true }).click()
      for (let i = 0; i < 34; i++) {
        await page.clock.runFor(500)
        await page.waitForTimeout(10)
      }
      await edit.getByText("Server error (HTTP 503)", { exact: true }).waitFor()
      assert.equal(await page.getByRole("button", { name: "Retry", exact: true }).count(), 1, "exactly one Retry, inside the dialog")
      await page.unroute("**/api/rule-lists/us", failing)
      await edit.getByRole("button", { name: "Retry", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.equal(daemon.ruleList("us").text, "video.example\nmusic.example\n", "the Retry saved")
    } finally {
      await close()
    }
  })

  test("a troubled row's words read 4.5:1 on its ground in either theme", async () => {
    seed(US, COMMUNITY)
    daemon.fetchedSource("community", { failureCode: "timeout" })
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("rule-lists", { width: WIDE, theme })
      try {
        const row = listRow(page, "Community")
        await row.getByText("Refresh failing: Timeout").waitFor()
        await page.mouse.move(0, 0)
        for (const [words, ratio] of await row.evaluate(wordsContrast)) assert.ok(ratio >= 4.5, `${theme}: "${words}" reads ${ratio}:1`)
      } finally {
        await close()
      }
    }
  })

  test("a dialog's Save shows progress while out, takes no close meanwhile, lands with no console errors, and leaves the keys off the body", async () => {
    seed(US, COMMUNITY)
    const { page, close } = await open("rule-lists", { width: WIDE, clock: true })
    const errors = []
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
    page.on("pageerror", (e) => errors.push(String(e)))
    try {
      const insp = await inspect(page, "US streaming")
      await insp.getByRole("button", { name: "Edit", exact: true }).click()
      const edit = dialog(page, "Edit entries")
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("video.example\nmusic.example\n")
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/rule-lists/us", async (r) => {
        if (r.request().method() === "PUT") await held
        await r.continue()
      })
      const save = edit.getByRole("button", { name: "Save list", exact: true })
      await save.click()
      await until(async () => (await save.getAttribute("aria-busy")) === "true", "Save stays and spins")
      await page.clock.fastForward(1_200)
      await edit.getByText("Still saving…", { exact: true }).waitFor()
      await page.keyboard.press("Escape")
      assert.equal(await edit.isVisible(), true, "nothing closes it while its Save is out")
      release()
      await edit.waitFor({ state: "detached" })
      await until(() => page.evaluate(() => document.activeElement !== document.body), "the keys land on the page, not the body")
      assert.deepEqual(errors, [], "no router or console errors")
    } finally {
      await close()
    }
  })

  test("Edit entries says Saving interrupts both clients on its route as a count whose card opens above Save, and Needs attention pressed reads 4.5:1 in both themes", async () => {
    seed(US, COMMUNITY)
    daemon.fetchedSource("community", { failureCode: "timeout" })
    const sr = splitRouteView("sr-tv", 1, { name: "Home", default: { kind: "direct" }, rules: [{ id: "r1", list: "us", exit: { kind: "block" } }] }, ["tv", "lr"])
    const splits = new Map([["sr-tv", sr]])
    const tv = slotView("tv", 1, { name: "Apple TV", exit: { kind: "split", split: "sr-tv" }, default: { kind: "direct" }, rules: [ruleView("r1", "us", { kind: "block" })] }, splits)
    const lr = slotView("lr", 1, { name: "Living room", exit: { kind: "split", split: "sr-tv" }, default: { kind: "direct" }, rules: [ruleView("r1", "us", { kind: "block" })] }, splits)
    daemon.set({ splitRoutes: splits, slots: new Map([["eu", daemon.slot("eu")], ["tv", tv], ["lr", lr]]) })

    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("rule-lists", { width: WIDE, theme })
      try {
        const chip = library(page).getByRole("button", { name: /^Needs attention \(1\)$/ })
        await chip.click()
        await until(async () => (await chip.getAttribute("data-state")) === "on", "pressed")
        await page.mouse.move(0, 0)
        /* Its colours ease in: measured once they stand. */
        await chip.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
        const ratios = await chip.evaluate((el) => {
          const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
          const over = (c) => { paint.fillStyle = c; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3) }
          const lum = (rgb) => { const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
          const grounds = []
          for (let at = el; at; at = at.parentElement) grounds.unshift(getComputedStyle(at).backgroundColor)
          let under = over("#fff")
          for (const g of grounds) under = over(g)
          const [bg, fg] = [lum(under), lum(over(getComputedStyle(el).color))]
          return Math.round(((Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05)) * 100) / 100
        })
        assert.ok(ratios >= 4.5, `${theme}: pressed Needs attention reads ${ratios}:1`)
      } finally {
        await close()
      }
    }

    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const insp = await inspect(page, "US streaming")
      await insp.getByRole("button", { name: "Edit", exact: true }).click()
      const edit = dialog(page, "Edit entries")
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("video.example\nextra.example\n")
      const notice = edit.getByRole("button", { name: /Saving interrupts Apple TV and Living room/ })
      await notice.waitFor()
      assert.equal((await notice.innerText()).trim(), "Saving interrupts 2 clients")
      await notice.click()
      const card = page.locator("[data-radix-popper-content-wrapper]").first()
      await card.getByText("Apple TV", { exact: true }).waitFor()
      await card.getByText("Living room", { exact: true }).waitFor()
      const [cardBox, saveBox] = [await card.boundingBox(), await edit.getByRole("button", { name: "Save list" }).boundingBox()]
      assert.ok(cardBox.y + cardBox.height <= saveBox.y + 1, `client card opens above Save (card bottom ${cardBox.y + cardBox.height} vs save top ${saveBox.y})`)
    } finally {
      await close()
    }
  })
})

describe("the inspector's place and its default", () => {
  /* The outline's column reaches 4px past its track each side, room for a focused control's ring inside its scroll. */
  test("Rule lists' outline stands 288px beside its inspector at 1280 and 1440, and from 1024 a laptop's too, while a split route docks 600 and 352 px, and 712 and 400, nothing pushed and nothing scrolling sideways", async () => {
    seed(US, COMMUNITY, bundle())
    seedSplit([ruleView("r1", "us", { kind: "block" })])
    for (const [width, height, outline, detail] of [[1024, 768, 240 + 8, 456], [1280, 800, 288 + 8, 664], [1440, 900, 288 + 8, 824]]) {
      const { page, close } = await open("rule-lists", { width, height })
      try {
        await inspector(page).getByRole("heading").first().waitFor()
        assert.deepEqual(await columns(page), [outline, detail], `${width}: the outline's column and the inspector's`)
        await listRow(page, "Community").getByRole("link").first().click()
        await inspector(page).getByRole("heading", { name: "Community", exact: true }).waitFor()
        assert.equal(await library(page).isVisible(), true, `${width}: the outline stays beside it, nothing pushed`)
        assert.equal(await inspector(page).getByRole("button", { name: "Rule lists", exact: true }).isVisible(), false, `${width}: no back bar beside the outline`)
        assert.equal(await overflows(page), false)
      } finally {
        await close()
      }
    }
    for (const [width, height, main, side] of [[1280, 800, 600, 352], [1440, 900, 712, 400]]) {
      const { page, close } = await open("split-routes/sr-tv", { width, height })
      try {
        await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
        assert.deepEqual(await columns(page), [main, side], `${width}: a split route docks as it did`)
        const tester = main === 600 ? await page.locator("[data-slot=match-tester] input").boundingBox() : null
        if (tester) assert.ok(tester.width < 600, `the tester's field fits its column: ${tester.width}`)
        assert.equal(await overflows(page), false)
      } finally {
        await close()
      }
    }
  })

  test("the default is the first entry in red trouble in the order the page draws them, before an amber one above it, else the first entry, and an empty page has no inspector at any width", async () => {
    seed(US, COMMUNITY, profile(BLOCK, { ...PROXY, state: { ...PROXY.state, removedUpstream: true } }, DIRECT_IP))
    daemon.fetchedSource("community", { failureCode: "timeout" })
    let { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await inspector(page).getByRole("heading", { name: "RoscomVPN · Proxy sites", exact: true }).waitFor()
      assert.equal(await toneOf(nav(page).getByText("Removed upstream", { exact: true })), "bad", "the sidebar ranks it alike")
    } finally {
      await close()
    }
    seed(US, bundle())
    ;({ page, close } = await open("rule-lists", { width: WIDE }))
    try {
      await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
    } finally {
      await close()
    }
    daemon.set(seedRules())
    for (const width of [390, 1280, 1440]) {
      ;({ page, close } = await open("rule-lists", { width, touch: width === 390 }))
      try {
        await library(page).getByText("No rule lists", { exact: true }).waitFor()
        assert.equal(await inspector(page).count(), 0, `${width}: no inspector`)
        assert.equal(await library(page).getByRole("button", { name: "Add rule list" }).isVisible(), true)
        assert.equal(await overflows(page), false)
      } finally {
        await close()
      }
    }
  })

  test("on a phone a route's name in Used by opens the route itself, not its list's inspector over it", async () => {
    seed(US)
    seedSplit([ruleView("r1", "us", { kind: "block" })])
    const { page, close } = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      await listRow(page, "US streaming").getByRole("link").first().click()
      await inspector(page).locator("[data-slot=used-by-route]").getByRole("link", { name: "Home" }).click()
      await page.waitForURL(/\/split-routes\/sr-tv$/)
      await ruleAt(page, 1).waitFor()
      assert.equal(await inspector(page).isVisible(), false, "the route in sight")
    } finally {
      await close()
    }
  })
})

describe("the inspector reads and acts", () => {
  test("a list's name renames at once with nothing else sent, and a name the daemon refuses opens again under the heading", async () => {
    seed(COMMUNITY, bundle())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const insp = await inspect(page, "Streaming")
      await insp.getByRole("button", { name: "Rename Streaming" }).click()
      await insp.getByRole("textbox", { name: "Name of Streaming" }).fill("Video")
      await page.keyboard.press("Enter")
      await insp.getByRole("heading", { name: "Video", exact: true }).waitFor()
      assert.deepEqual(sent("PUT", "api/rule-lists/streaming"), { name: "Video", origin: { kind: "from", sourceId: "geo", pick: { kind: "tags", tags: ["netflix", "youtube"] } } }, "its tags as stored, so nothing is read")
      /* Refused as the daemon refuses a name another list took meanwhile, at the view revision it stands at. */
      const { revision } = await fetch(`${daemon.url}api/state`).then((r) => r.json())
      const taken = (r) => (r.request().method() === "PUT" ? r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": String(revision) }, body: JSON.stringify({ kind: "validation", reason: "nameTaken", message: "That name is already in use." }) }) : r.continue())
      await page.route("**/api/rule-lists/streaming", taken)
      await insp.getByRole("button", { name: "Rename Video" }).click()
      await insp.getByRole("textbox", { name: "Name of Video" }).fill("Taken")
      await page.keyboard.press("Enter")
      const field = insp.locator("[data-slot=inspector-heading]").getByRole("textbox", { name: /^Name of / })
      await field.waitFor()
      await insp.locator("[data-slot=inspector-heading]").getByText("Name in use", { exact: true }).waitFor()
      assert.equal(await field.inputValue(), "Taken", "the field opens again on what was sent")
    } finally {
      await close()
    }
  })

  test("a bundle's name renames at once, its URL kept unseen and its schedule as stored, and its Settings change the URL in a dialog that says what a new URL interrupts", async () => {
    seed(bundle())
    seedSplit([ruleView("r1", "streaming", { kind: "block" })])
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await sourceRow(page, "geosite.dat").click()
      const insp = inspector(page)
      await insp.getByRole("button", { name: "Rename geosite.dat" }).click()
      await insp.getByRole("textbox", { name: "Name of geosite.dat" }).fill("Geo")
      await page.keyboard.press("Enter")
      await insp.getByRole("heading", { name: "Geo", exact: true }).waitFor()
      assert.deepEqual(sent("PUT", "api/rule-sources/geo"), { name: "Geo", url: null, refreshEverySeconds: 21_600, paused: false })
      await insp.getByRole("button", { name: "Settings", exact: true }).click()
      const settings = dialog(page, "Settings")
      await settings.getByRole("radio", { name: "12h" }).click()
      assert.equal(await settings.getByText(/interrupt/).count(), 0, "a schedule interrupts nothing, and says nothing of it")
      const url = settings.getByRole("textbox", { name: "URL" })
      assert.equal(await url.inputValue(), GEO_URL)
      await url.fill("https://mirror.example/v2fly/geosite.dat")
      await settings.getByText("Saving interrupts Apple TV", { exact: true }).waitFor()
      await settings.getByRole("button", { name: "Save", exact: true }).click()
      await settings.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-sources/geo"), { name: "Geo", url: "https://mirror.example/v2fly/geosite.dat", refreshEverySeconds: 43_200, paused: false })
    } finally {
      await close()
    }
  })

  test("a paused source says Auto-refresh off beside its Refresh, which asks even before its first snapshot, and nothing of it in the outline, where it is no trouble", async () => {
    const paused = remoteRuleList("community", "Community", { entries: 1500, source: { paused: true } })
    const unread = { ...GEO, paused: true, fetch: { ...GEO.fetch, outcome: "never", updatedAt: null, checkedAt: null } }
    seed(paused, { source: unread, lists: [{ ...STREAMING, domainCount: 0, state: { ...STREAMING.state, updatedAt: null } }] })
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await listRow(page, "Community").waitFor()
      assert.equal(await library(page).getByText(/Auto-refresh off/).count(), 0, "a row's second line is its trouble alone")
      assert.equal(await listRow(page, "Streaming").getByText("No entries").count(), 0, "a list its paused bundle never read is no No entries")
      const insp = await inspect(page, "Community")
      await insp.locator("[data-slot=freshness]").getByText(/^Auto-refresh off · Updated /).waitFor()
      await sourceRow(page, "geosite.dat").click()
      await insp.locator("[data-slot=freshness]").getByText("Auto-refresh off · no snapshot yet", { exact: true }).waitFor()
      const refresh = insp.getByRole("button", { name: "Refresh", exact: true })
      assert.equal(await refresh.isEnabled(), true, "never stuck on a disabled Fetching…")
      await refresh.click()
      await until(() => requests("POST", "api/rule-sources/geo/refresh").length === 1, "the refresh is asked for")
    } finally {
      await close()
    }
  })

  test("Needs attention keeps a failing bundle's header over its troubled lists alone, and says how many well ones it hides", async () => {
    const OTHER = pickedList("other", "Other", "geo", { kind: "tags", tags: ["google"] })
    seed(US, bundle(STREAMING, OTHER))
    daemon.fetchedSource("geo", { failureCode: "timeout" })
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await library(page).getByRole("button", { name: "Needs attention (1)" }).click()
      await sourceRow(page, "geosite.dat").getByText("Refresh failing: Timeout").waitFor()
      await rail(page, "geosite.dat").getByText("2 healthy lists hidden", { exact: true }).waitFor()
      assert.equal(await rail(page, "geosite.dat").locator("li[data-list]").count(), 0, "its well lists hidden")
      assert.equal(await listRow(page, "US streaming").count(), 0)
    } finally {
      await close()
    }
  })
})

/** The destination test's answer line, its field and its Test. */
const verdict = (page) => inspector(page).locator("[data-slot=match-verdict]")
const destination = (page) => inspector(page).getByRole("textbox", { name: "Test a domain or IPv4" })
const matchedIds = (page) => library(page).locator("li[data-matched]").evaluateAll((all) => all.map((li) => li.dataset.list))
const ADS = ruleList("ads", "Ads", "ads.example\n")
const VIDEO = { ...STREAMING, matches: { domains: ["domain:video.example"], ips: [] } }

describe("the destination test", () => {
  test("pinned over the outline, it opens beside it with the keys in its field, marks and lists what it matches, says where each split route sends it, and lives in the address", async () => {
    seed(US, ADS, bundle(VIDEO))
    seedSplit([ruleView("r1", "us", { kind: "block" }), ruleView("r2", "streaming", { kind: "direct" })])
    const { page, close } = await open("rule-lists", { width: 1280, height: 800 })
    try {
      await testRow(page).click()
      await inspector(page).getByRole("heading", { name: "Test a destination", exact: true }).waitFor()
      assert.equal(new URL(page.url()).searchParams.get("test"), "", "the test open, nothing asked yet")
      await until(() => destination(page).evaluate((el) => el === document.activeElement), "the keys in its field beside the outline")
      assert.equal(await testRow(page).getAttribute("aria-current"), "true")
      assert.equal(await inspector(page).locator("[data-slot=match-tester] svg.lucide-crosshair").count(), 1, "a crosshair, not a magnifier")
      await destination(page).fill("Video.Example")
      await page.keyboard.press("Enter")
      await verdict(page).filter({ hasText: "video.example · Domain — Matches 2 of 3 rule lists" }).waitFor()
      await until(() => new URL(page.url()).searchParams.get("test") === "video.example", "the address keeps its answer's form")
      assert.deepEqual(await matchedIds(page), ["us", "streaming"])
      await listRow(page, "US streaming").getByText("Matched", { exact: true }).waitFor()
      await testRow(page).getByText("video.example · 2 lists", { exact: true }).waitFor()
      const lists = inspector(page).locator("section").filter({ has: page.getByRole("heading", { name: "Matching lists" }) })
      assert.deepEqual(await lists.getByRole("link").evaluateAll((all) => all.map((a) => a.querySelector(".truncate").textContent)), ["Streaming", "US streaming"])
      await lists.getByRole("link").filter({ hasText: "geosite.dat · Bundle" }).waitFor()
      await lists.getByRole("link").filter({ hasText: "Manual" }).waitFor()
      const routes = inspector(page).locator("[data-slot=route-verdict]")
      assert.equal((await routes.innerText()).replace(/\s+/g, " "), "Home Matches Rule 1 (US streaming) → Block · also in Rule 2 (shadowed).")
      assert.match(await routes.getByRole("link", { name: "Home" }).getAttribute("href"), /\/split-routes\/sr-tv\?inspect=us$/, "the route opens on the rule that wins")
      await inspector(page).getByText("Domains match TCP only (UDP 443 is blocked; other UDP ports go to Everything else)", { exact: true }).waitFor()
      assert.equal(await overflows(page), false)

      const asked = requests("POST", "api/rule-lists/match").length
      await page.reload()
      await verdict(page).filter({ hasText: "Matches 2 of 3 rule lists" }).waitFor()
      assert.equal(requests("POST", "api/rule-lists/match").length, asked + 1, "a reload tests the address's destination again")
      assert.deepEqual(await matchedIds(page), ["us", "streaming"])

      await lists.getByRole("link").filter({ hasText: "Streaming" }).first().click()
      await inspector(page).getByRole("heading", { name: "Streaming", exact: true }).waitFor()
      const at = new URL(page.url()).searchParams
      assert.deepEqual([at.get("inspect"), at.get("test")], ["streaming", "video.example"], "a list opened from the test keeps it")
      assert.deepEqual(await matchedIds(page), ["us", "streaming"])
      await listRow(page, "Ads").getByRole("link").click()
      await inspector(page).getByRole("heading", { name: "Ads", exact: true }).waitFor()
      assert.equal(new URL(page.url()).searchParams.get("test"), "video.example", "as does one opened from the outline")
      await testRow(page).click()
      await verdict(page).filter({ hasText: "Matches 2 of 3 rule lists" }).waitFor()
      assert.equal(new URL(page.url()).searchParams.has("inspect"), false)

      await library(page).getByRole("button", { name: "Clear destination test" }).click()
      await until(async () => (await matchedIds(page)).length === 0, "cleared, nothing matched")
      assert.equal(new URL(page.url()).searchParams.get("test"), "", "the test stays open, asking nothing")
      assert.equal(await testRow(page).getByText(/lists?$/).count(), 0)
      assert.equal(await verdict(page).count(), 0)
    } finally {
      await close()
    }
  })

  test("Escape clears a test whose text is gone, a destination nothing matches offers a list of it, and a refusal says why in amber with no Retry", async () => {
    seed(US, ADS)
    const { page, close } = await open("rule-lists?test=", { width: 1280, height: 800 })
    try {
      const field = destination(page)
      await field.fill("video.example")
      await page.keyboard.press("Enter")
      await verdict(page).filter({ hasText: "Matches 1 of 2 rule lists" }).waitFor()
      await field.fill("")
      await page.keyboard.press("Escape")
      await until(async () => (await matchedIds(page)).length === 0, "Escape cleared the answer its text no longer said")
      assert.equal(await verdict(page).count(), 0)
      assert.equal(await field.evaluate((el) => el === document.activeElement), true, "the keys stay in the field")

      await field.fill("nothing.example")
      await page.keyboard.press("Enter")
      await verdict(page).filter({ hasText: "nothing.example · Domain — Matches no rule list" }).waitFor()
      await inspector(page).getByRole("button", { name: "New rule list with nothing.example" }).click()
      const add = dialog(page, "Add rule list")
      assert.equal(await add.getByRole("textbox", { name: "URL or entries" }).inputValue(), "nothing.example", "Add rule list opens on the destination")
      await page.keyboard.press("Escape")
      await add.waitFor({ state: "detached" })

      await field.fill("10.0.0.1")
      await page.keyboard.press("Enter")
      const refused = inspector(page).getByRole("alert").filter({ hasText: "Private IPs never match rule lists" })
      await refused.waitFor()
      assert.equal(await toneOf(refused.getByText("Private IPs never match rule lists")), "warn")
      assert.equal(await refused.getByRole("button", { name: "Retry" }).count(), 0, "a refusal has no Retry")
      assert.equal(await inspector(page).locator("[data-slot=test-answer]").count(), 0, "and drops the answer before it")
    } finally {
      await close()
    }
  })

  test("a test that failed for want of an answer says so in red with its Retry, the answer before it dimmed under it, and its Retry's answer gives the keys back to the field", async () => {
    seed(US, ADS)
    const { page, close } = await open("rule-lists?test=video.example", { width: 1280, height: 800 })
    try {
      await verdict(page).filter({ hasText: "Matches 1 of 2 rule lists" }).waitFor()
      await page.route("**/api/rule-lists/match", (r) => r.fulfill({ status: 503, contentType: "text/plain", body: "busy" }), { times: 1 })
      await destination(page).fill("ads.example")
      await page.keyboard.press("Enter")
      const failed = inspector(page).getByRole("alert").filter({ hasText: "Couldn't test destination (HTTP 503)" })
      await failed.waitFor()
      assert.equal(await toneOf(failed.getByText("Couldn't test destination (HTTP 503)")), "bad")
      assert.equal(await inspector(page).locator("[data-slot=test-answer][data-stale]").count(), 1, "the answer before it stands, dimmed")
      assert.deepEqual(await matchedIds(page), ["us"], "its marks with it")
      await failed.getByRole("button", { name: "Retry", exact: true }).click()
      await verdict(page).filter({ hasText: "ads.example · Domain — Matches 1 of 2 rule lists" }).waitFor()
      assert.equal(await failed.count(), 0)
      await until(() => destination(page).evaluate((el) => el === document.activeElement), "the keys back in the field")
      assert.deepEqual(await matchedIds(page), ["ads"])
    } finally {
      await close()
    }
  })

  test("an edit of a list tests the destination again, its marks standing while it is out, and a list deleted since never counts", async () => {
    seed(US, ADS, ruleList("more", "More video", "video.example\n"))
    const { page, close } = await open("rule-lists?test=video.example", { width: 1280, height: 800 })
    try {
      await verdict(page).filter({ hasText: "Matches 2 of 3 rule lists" }).waitFor()
      let release
      const held = new Promise((r) => { release = r })
      await page.route("**/api/rule-lists/match", async (r) => { await held; await r.continue().catch(() => {}) }, { times: 1 })
      const asked = requests("POST", "api/rule-lists/match").length
      await listRow(page, "US streaming").getByRole("link").click()
      await inspector(page).getByRole("button", { name: "Edit", exact: true }).click()
      const edit = dialog(page, "Edit entries")
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("music.example\n")
      await edit.getByRole("button", { name: "Save list", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      await page.waitForTimeout(300)
      assert.deepEqual(await matchedIds(page), ["more", "us"], "the marks stand while the test is out again")
      release()
      await until(async () => JSON.stringify(await matchedIds(page)) === JSON.stringify(["more"]), "tested again, US streaming no longer matched")
      assert.equal(requests("POST", "api/rule-lists/match").length, asked + 1)
      daemon.changeRuleList("more", null)
      await until(async () => (await matchedIds(page)).length === 0, "a list deleted elsewhere is matched no more")
      await testRow(page).click()
      await verdict(page).filter({ hasText: "Matches no rule list" }).waitFor()
    } finally {
      await close()
    }
  })

  test("a split route's tester has a crosshair, and an edit of a list its rules match tests its destination again", async () => {
    seed(US, ADS)
    seedSplit([ruleView("r1", "us", { kind: "block" }), ruleView("r2", "ads", { kind: "direct" })])
    const { page, close } = await open("split-routes/sr-tv", { width: WIDE })
    try {
      const tester = main(page).locator("[data-slot=match-tester]")
      await tester.locator("svg.lucide-crosshair").waitFor()
      assert.equal(await tester.locator("svg.lucide-search").count(), 0)
      await tester.getByRole("textbox", { name: "Test a domain or IPv4" }).fill("video.example")
      await page.keyboard.press("Enter")
      await tester.getByRole("status").filter({ hasText: "Matches Rule 1 (US streaming) → Block" }).waitFor()
      await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
      await inspector(page).getByRole("button", { name: "Edit", exact: true }).click()
      const edit = dialog(page, "Edit entries")
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("music.example\n")
      await edit.getByRole("button", { name: "Save list", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      await tester.getByRole("status").filter({ hasText: "No rule matched → Everything else (Direct)" }).waitFor()
    } finally {
      await close()
    }
  })

  test("on a phone the test is pushed over the outline, its back bar taking the keys, a list it matches opens in its place, and back the Test row takes them again, its answer kept", async () => {
    seed(US, ADS)
    const { page, close } = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      await testRow(page).click()
      await until(async () => !(await library(page).isVisible()), "the test over the outline")
      const back = inspector(page).getByRole("button", { name: "Rule lists", exact: true })
      await until(() => back.evaluate((el) => el === document.activeElement), "the back bar has the keys, so no keyboard comes up")
      await destination(page).fill("video.example")
      await page.keyboard.press("Enter")
      await verdict(page).filter({ hasText: "Matches 1 of 2 rule lists" }).waitFor()
      await inspector(page).getByRole("link").filter({ hasText: "US streaming" }).click()
      await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
      await back.click()
      await library(page).waitFor()
      assert.equal(new URL(page.url()).search, "", "back on the outline")
      await until(() => testRow(page).evaluate((el) => el === document.activeElement), "the Test row has the keys again")
      await testRow(page).getByText("video.example · 1 list", { exact: true }).waitFor()
      assert.deepEqual(await matchedIds(page), ["us"])
      const clear = library(page).getByRole("button", { name: "Clear destination test" })
      const reach = await clear.evaluate(hitExtent)
      assert.ok(reach.w >= 44 && reach.h >= 44, `its × is a 44px target: ${JSON.stringify(reach)}`)
      await clear.click()
      await until(async () => (await matchedIds(page)).length === 0, "cleared")
      assert.equal(await overflows(page), false)
    } finally {
      await close()
    }
  })
})

describe("the outline keeps to what stands", () => {
  test("an address naming a list that has gone gives way to the default beside the outline, its address clean, and on a phone returns to the outline", async () => {
    seed(US, COMMUNITY)
    let { page, close } = await open("rule-lists?inspect=gone", { width: WIDE })
    try {
      await until(() => new URL(page.url()).search === "", "the dead address cleared")
      await inspector(page).getByRole("heading", { name: "Community", exact: true }).waitFor()
    } finally {
      await close()
    }
    ;({ page, close } = await open("rule-lists", { width: 390, height: 844, touch: true }))
    try {
      await listRow(page, "US streaming").getByRole("link").click()
      await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
      daemon.changeRuleList("us", null)
      await library(page).waitFor()
      await until(() => new URL(page.url()).search === "", "back on the outline")
      assert.equal(await inspector(page).isVisible(), false)
    } finally {
      await close()
    }
  })

  test("Needs attention ends with the last trouble, so one that comes later never filters the outline unasked", async () => {
    seed(US, COMMUNITY)
    daemon.fetchedSource("community", { failureCode: "timeout" })
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const attention = library(page).getByRole("button", { name: /^Needs attention/ })
      await attention.click()
      await until(async () => (await library(page).locator("li[data-list]").count()) === 1, "Community alone")
      daemon.fetchedSource("community", {})
      await attention.waitFor({ state: "detached" })
      await until(async () => (await library(page).locator("li[data-list]").count()) === 2, "every list")
      daemon.fetchedSource("community", { failureCode: "timeout" })
      await attention.waitFor()
      assert.equal(await attention.getAttribute("aria-pressed"), "false", "the new trouble asks before it filters")
      assert.equal(await library(page).locator("li[data-list]").count(), 2)
    } finally {
      await close()
    }
  })

  test("a list of a bundle or profile leads up to it by its breadcrumb, beside Rule lists and a split route alike, and a source's pane lists its lists", async () => {
    seed(US, bundle(), profile())
    seedSplit([ruleView("r1", "p-block", { kind: "block" })])
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const insp = await inspect(page, "Block sites", "RoscomVPN · Block sites")
      const crumb = insp.getByRole("navigation", { name: "Breadcrumb" })
      assert.equal((await crumb.innerText()).replace(/\s+/g, " "), "RoscomVPN / Block sites")
      await crumb.getByRole("button", { name: "RoscomVPN" }).click()
      await insp.getByRole("heading", { name: "RoscomVPN", exact: true }).waitFor()
      assert.match(page.url(), /inspect=source(%3A|:)roscom/)
      assert.deepEqual(await insp.locator("li button [data-slot=item-title] .truncate").allInnerTexts(), ["Block sites", "Proxy sites", "Direct IPs"])
      assert.equal(await (await inspect(page, "US streaming")).getByRole("navigation", { name: "Breadcrumb" }).count(), 0, "a pasted list has none")
      await page.goto(`${daemon.url}split-routes/sr-tv`)
      await insp.getByRole("heading", { name: "RoscomVPN · Block sites", exact: true }).waitFor()
      await insp.getByRole("navigation", { name: "Breadcrumb" }).getByRole("button", { name: "RoscomVPN" }).click()
      await insp.getByRole("heading", { name: "RoscomVPN", exact: true }).waitFor()
      await insp.getByRole("button", { name: "Create split route" }).waitFor()
    } finally {
      await close()
    }
  })

  test("Back over a dialog's draft asks first, off the page beside the outline and off the list on a phone, and Keep editing stays where it was", async () => {
    seed(US, COMMUNITY)
    for (const [width, touch] of [[WIDE, false], [390, true]]) {
      const { page, close } = await open(touch ? "rule-lists" : "", { width, height: 844, touch })
      try {
        if (!touch) await nav(page).getByRole("link", { name: /^Rule lists/ }).click()
        await listRow(page, "US streaming").getByRole("link").click()
        await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
        const at = page.url()
        await inspector(page).getByRole("button", { name: "Edit", exact: true }).click()
        const edit = dialog(page, "Edit entries")
        const text = edit.getByRole("textbox", { name: "Entries" })
        await until(async () => (await text.inputValue()) !== "", "its text")
        await text.fill("video.example\nmusic.example\n")
        await page.goBack()
        const ask = page.getByRole("alertdialog", { name: /^Discard changes/ })
        await ask.getByRole("button", { name: "Keep editing" }).click()
        await ask.waitFor({ state: "detached" })
        assert.equal(page.url(), at, `${width}: the address stays`)
        assert.equal(await text.inputValue(), "video.example\nmusic.example\n", `${width}: the draft kept`)
        await page.goBack()
        await ask.getByRole("button", { name: "Discard", exact: true }).click()
        await edit.waitFor({ state: "detached" })
        await until(() => !new URL(page.url()).searchParams.has("inspect"), `${width}: Discard goes back`)
        if (!touch) assert.equal(new URL(page.url()).pathname, BASE, "off the page")
        assert.equal(daemon.ruleList("us").text, US.text, "nothing saved")
      } finally {
        await close()
      }
    }
  })
})

describe("the outline's reach and ink", () => {
  const troubledSeed = () => {
    seed(US, ADS, COMMUNITY, bundle({ ...VIDEO, state: { ...VIDEO.state, failureCode: "missing_tag", missingTags: ["youtube"] } }), profile())
    daemon.fetchedSource("community", { failureCode: "timeout" })
  }

  test("under a finger every press of the outline and the test is 44px tall, an icon's 44px square, and nothing runs past the screen", async () => {
    troubledSeed()
    const { page, close } = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      await listRow(page, "Community").waitFor()
      await testRow(page).click()
      await destination(page).fill("video.example")
      await page.keyboard.press("Enter")
      await verdict(page).filter({ hasText: "Matches" }).waitFor()
      const short = async (scope) => {
        const out = []
        for (const el of await scope.all()) {
          if (!(await el.isVisible())) continue
          await el.scrollIntoViewIfNeeded()
          const { w, h } = await el.evaluate(hitExtent)
          const icon = (await el.innerText()).trim() === ""
          if (h < 44 || (icon && w < 44)) out.push(`${(await el.getAttribute("aria-label")) ?? (await el.innerText()).trim().slice(0, 24)} ${w}×${h}`)
        }
        return out
      }
      assert.deepEqual(await short(inspector(page).locator("a, button")), [], "the test's presses")
      const field = await destination(page).locator("xpath=..").boundingBox()
      assert.ok(field.height >= 36, `its field is 36px: ${field.height}`)
      await inspector(page).getByRole("button", { name: "Rule lists", exact: true }).click()
      await library(page).waitFor()
      assert.deepEqual(await short(library(page).locator("a, button")), [], "the outline's presses")
      const search = await library(page).getByRole("textbox", { name: "Search rule lists" }).locator("xpath=..").boundingBox()
      assert.ok(search.height >= 36, `Search is 36px: ${search.height}`)
      assert.equal(await overflows(page), false)
    } finally {
      await close()
    }
  })

  test("the row asked for, the default beside it, pressed Needs attention, troubles, badges and buttons read 4.5:1 on their ground in either theme", async () => {
    troubledSeed()
    const low = (pairs) => pairs.filter(([, ratio]) => ratio < 4.5)
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("rule-lists?test=video.example", { width: 1280, height: 800, theme })
      try {
        await verdict(page).filter({ hasText: "Matches" }).waitFor()
        await library(page).getByRole("button", { name: /^Needs attention/ }).click()
        await library(page).getByRole("button", { name: /^Needs attention/ }).click()
        await page.mouse.move(0, 0)
        await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)))
        assert.deepEqual(low(await library(page).evaluate(wordsContrast)), [], `${theme}: the outline with the test's row asked for and its marks`)
        assert.deepEqual(low(await inspector(page).evaluate(wordsContrast)), [], `${theme}: the test`)
        const asked = library(page).locator('li[data-list="streaming"]')
        await asked.getByRole("link").click()
        await inspector(page).getByRole("heading", { name: "Streaming", exact: true }).waitFor()
        await page.mouse.move(0, 0)
        assert.equal(await asked.locator("a").getAttribute("aria-current"), "true")
        assert.deepEqual(low(await asked.evaluate(wordsContrast)), [], `${theme}: a list asked for, Matched and in trouble`)
        await library(page).getByRole("button", { name: /^Needs attention/ }).click()
        await until(async () => (await library(page).getByRole("button", { name: /^Needs attention/ }).getAttribute("aria-pressed")) === "true", "pressed")
        await page.mouse.move(0, 0)
        await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)))
        assert.deepEqual(low(await library(page).locator("[data-slot=toggle]").evaluate(wordsContrast)), [], `${theme}: Needs attention pressed`)
      } finally {
        await close()
      }
      const plain = await open("rule-lists", { width: 1280, height: 800, theme })
      try {
        await inspector(plain.page).getByRole("heading").first().waitFor()
        await plain.page.mouse.move(0, 0)
        const shown = plain.page.locator("[data-slot=inspected] [data-selected=docked]")
        assert.deepEqual(low(await shown.evaluate(wordsContrast)), [], `${theme}: the default row beside the inspector`)
      } finally {
        await plain.close()
      }
    }
  })
})

describe("Add rule list", () => {
  test("a happ:// or incy:// deeplink is refused as it is typed, with nothing sent", async () => {
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill("happ://routing/onadd/eyJOYW1lIjoiUiJ9")
      await add.getByText("Deeplinks can't auto-update — paste the raw JSON profile URL instead", { exact: true }).waitFor()
      assert.equal(await add.getByRole("button", { name: "Add", exact: true }).isDisabled(), true)
      assert.equal(requests("POST", "api/rule-sources/inspect").length, 0)
    } finally {
      await close()
    }
  })

  test("a URL on a VPN subscription's host is named by its host, never by its path, which may be the subscription's token", async () => {
    seedAuroraHost()
    daemon.set({ listProfiles: new Map([["https://aurora.example/profile-token", { ...PROFILE, name: "" }]]) })
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const add = await openAdd(page)
      const text = add.getByRole("textbox", { name: "URL or entries" })
      await text.fill("https://aurora.example/private-path-token")
      await statusOf(add).filter({ hasText: "Single list" }).waitFor()
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "aurora.example")
      await text.fill("https://aurora.example/profile-token")
      await statusOf(add).filter({ hasText: "Profile · Unnamed" }).waitFor()
      assert.equal(await add.getByRole("textbox", { name: "Profile name" }).inputValue(), "aurora.example", "a profile with no name of its own")
      await text.fill("https://aurora.example/sub/geosite.dat")
      await statusOf(add).filter({ hasText: "Bundle · 4 tags" }).waitFor()
      assert.equal(await add.getByRole("textbox", { name: "Bundle name" }).inputValue(), "aurora.example", "a bundle")
      await text.fill("https://lists.example/private-path-token")
      await statusOf(add).filter({ hasText: "Single list" }).waitFor()
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "private-path-token", "another host's file names it")
    } finally {
      await close()
    }
  })

  test("a .dat URL is a bundle: its tags are picked inline, no second step, its bundle needs a name, and Add list makes the source and its first list", async () => {
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(GEO_URL)
      await statusOf(add).filter({ hasText: "Bundle · 4 tags" }).waitFor()
      const press = add.getByRole("button", { name: "Add list", exact: true })
      await tagBox(add, "netflix").click()
      await tagBox(add, "youtube").click()
      assert.equal(await add.getByRole("textbox", { name: "List name" }).inputValue(), "Netflix +1", "named of its tags")
      await add.getByRole("textbox", { name: "Bundle name" }).fill("")
      await add.getByText("Required", { exact: true }).waitFor()
      assert.equal(await press.isDisabled(), true, "a blank bundle name goes no further")
      await add.getByRole("textbox", { name: "Bundle name" }).fill("Geo")
      await add.getByRole("textbox", { name: "List name" }).fill("Video")
      await press.click()
      await add.waitFor({ state: "detached" })
      await inspector(page).getByRole("heading", { name: "Video", exact: true }).waitFor()
      const body = sent("PUT", "api/rule-sources")
      assert.deepEqual([body.name, body.initial], ["Geo", { kind: "bundle", listName: "Video", tags: ["netflix", "youtube"] }])
      await rail(page, "Geo").locator("li[data-list]").filter({ hasText: "Video" }).waitFor()
    } finally {
      await close()
    }
  })

  test("a URL added already offers another list of its bundle in place, or opens the list of a single URL", async () => {
    seed(COMMUNITY, bundle())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      let add = await openAdd(page)
      const text = add.getByRole("textbox", { name: "URL or entries" })
      await text.fill(GEO_URL)
      await add.getByText("Already added as geosite.dat", { exact: true }).waitFor()
      await add.getByRole("button", { name: "Add a list to geosite.dat" }).click()
      const into = dialog(page, "Add list to geosite.dat")
      await tagBox(into, "google").waitFor()
      await page.keyboard.press("Escape")
      await into.waitFor({ state: "detached" })
      add = await openAdd(page)
      await text.fill("https://lists.example/community")
      await add.getByText("Already added as Community", { exact: true }).waitFor()
      assert.equal(await add.getByRole("button", { name: "Add", exact: true }).isDisabled(), true)
      await add.getByRole("button", { name: "Open Community" }).click()
      await add.waitFor({ state: "detached" })
      await inspector(page).getByRole("heading", { name: "Community", exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("a single URL's list's Settings need its URL: cleared, it says so and Save list waits", async () => {
    seed(COMMUNITY)
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await inspector(page).getByRole("heading", { name: "Community", exact: true }).waitFor()
      await inspector(page).getByRole("button", { name: "Settings", exact: true }).click()
      const edit = dialog(page, "Settings")
      const url = edit.getByLabel("URL", { exact: true })
      assert.equal(await url.inputValue(), "https://lists.example/community")
      await url.fill("")
      await edit.getByText("Required", { exact: true }).waitFor()
      assert.equal(await url.getAttribute("aria-invalid"), "true")
      const save = edit.getByRole("button", { name: "Save list", exact: true })
      assert.equal(await save.isDisabled(), true, "an empty URL is no Save")
      await url.fill("https://lists.example/community-2")
      assert.equal(await save.isEnabled(), true)
      assert.equal(requests("PUT", "api/rule-sources/community").length, 0, "nothing sent")
    } finally {
      await close()
    }
  })
})

describe("a routing profile's import", () => {
  test("added over Rule lists, its rules are previewed in their order with one proxy pick, Add and create split route opens a new split route of it with that proxy, Everything else following it", async () => {
    daemon.set({ listProfiles: new Map([[PROFILE_URL, PROFILE]]) })
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(PROFILE_URL)
      await statusOf(add).filter({ hasText: "Profile · RoscomVPN · 4 lists" }).waitFor()
      assert.equal(await add.getByRole("textbox", { name: "Profile name" }).inputValue(), "RoscomVPN", "named as the profile names itself")
      const rules = add.getByRole("list", { name: "Profile rules" })
      assert.deepEqual((await rules.locator("li").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim()), [
        "1 Block sites · 743 domains → Block", "2 Proxy sites · 1.2k domains → the proxy", "3 Direct sites · 50.2k domains → Direct", "4 Direct IPs · 36.9k IPv4 → Direct", "Everything else → the proxy",
      ])
      const create = add.getByRole("button", { name: "Add and create split route" })
      assert.equal(await create.isDisabled(), true, "its proxies need an Exit")
      assert.equal(await add.getByRole("checkbox", { name: /Set Everything else to/ }).getAttribute("aria-checked"), "true", "Everything else follows the profile on a new route")
      await add.getByRole("combobox", { name: "Proxy exit" }).click()
      await opened(page).getByRole("option").filter({ hasText: "Amsterdam" }).first().click()
      await create.click()
      await until(() => fromProfileOf(page) !== undefined, "a new split route of the profile opens")
      assert.deepEqual(sent("PUT", "api/rule-sources"), { name: "RoscomVPN", url: PROFILE_URL, refreshEverySeconds: 21_600, paused: false, initial: { kind: "profile" } })
      await main(page).getByRole("textbox", { name: "Name of RoscomVPN" }).waitFor()
      const exits = await Promise.all([1, 2, 3, 4].map((n) => exitOfRule(page, n).innerText()))
      assert.deepEqual(exits, ["Block", "Amsterdam", "Direct", "Direct"])
      assert.equal(await main(page).getByRole("combobox", { name: "Everything else exit" }).innerText(), "Amsterdam")
      await main(page).getByRole("button", { name: "Create", exact: true }).click()
      await until(() => new URL(page.url()).pathname.startsWith(`${BASE}split-routes/`), "the split route made opens")
      const [made] = daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(`${BASE}api/split-routes/`) && r.status === 200)
      const body = JSON.parse(made.body)
      assert.deepEqual([body.name, body.default, body.rules.map((r) => r.exit.kind)], ["RoscomVPN", { kind: "server", server: "l-ams" }, ["block", "server", "direct", "direct"]])
    } finally {
      await close()
    }
  })

  test("Add N lists alone adds them, the dialog closing onto the profile in the inspector", async () => {
    daemon.set({ listProfiles: new Map([[PROFILE_URL, PROFILE]]) })
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(PROFILE_URL)
      await add.getByRole("button", { name: "Add 4 lists", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await inspector(page).getByRole("heading", { name: "RoscomVPN", exact: true }).waitFor()
      await rail(page, "RoscomVPN").waitFor()
    } finally {
      await close()
    }
  })

  test("added over a split route's rule, Insert puts its rules where the rule was in their order, its proxy picked once, the room checked before the press, and Undo over the rules takes them out of the draft alone", async () => {
    daemon.set({ listProfiles: new Map([[PROFILE_URL, PROFILE]]) })
    seed(US)
    seedSplit([ruleView("r1", "us", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv", { width: WIDE })
    try {
      await main(page).getByRole("button", { name: "Add rule" }).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "URL or entries" }).fill(PROFILE_URL)
      const insert = add.getByRole("button", { name: "Insert 4 rules", exact: true })
      await insert.waitFor()
      assert.equal(await add.getByRole("checkbox", { name: /Set Everything else to/ }).getAttribute("aria-checked"), "false", "a populated route keeps its own")
      await add.getByText(/Keep current Everything else/).waitFor()
      assert.equal(await insert.isDisabled(), true, "its proxy is still to pick")
      await add.getByRole("combobox", { name: "Proxy exit" }).click()
      const menu = opened(page)
      await menu.getByRole("option").filter({ hasText: "All Aurora" }).first().waitFor()
      const values = await optionValues(menu)
      assert.equal(values.includes("direct") || values.includes("block"), false, `a proxy's Exit is a server's: ${values}`)
      await menu.getByRole("option").filter({ hasText: "All Aurora" }).first().click()
      await insert.click()
      await add.waitFor({ state: "detached" })
      const strip = main(page).locator("[data-slot=inserted]")
      await strip.getByText("Inserted 4 rules", { exact: true }).waitFor()
      await inspector(page).getByRole("heading", { name: "RoscomVPN", exact: true }).waitFor()
      const names = await Promise.all([1, 2, 3, 4, 5].map((n) => listOfRule(page, n).innerText()))
      assert.deepEqual(names, ["US streaming", "RoscomVPN · Block sites", "RoscomVPN · Proxy sites", "RoscomVPN · Direct sites", "RoscomVPN · Direct IPs"])
      const exits = await Promise.all([2, 3, 4, 5].map((n) => exitOfRule(page, n).innerText()))
      assert.deepEqual(exits, ["Block", "All Aurora", "Direct", "Direct"])
      await strip.getByRole("button", { name: "Undo" }).click()
      await until(async () => (await main(page).locator("[data-rule]").count()) === 2, "the draft back to its rule and the one it asked from")
      await strip.getByText("Insert undone · the lists stay in Rule lists", { exact: true }).waitFor()
      assert.equal(await listOfRule(page, 2).innerText(), "Select rule list", "the rule it was asked from is empty again")
      assert.equal(requests("PUT", "api/split-routes/sr-tv").length, 0)
    } finally {
      await close()
    }
  })

  test("an import that won't fit says how much room the route has before the press", async () => {
    daemon.set({ listProfiles: new Map([[PROFILE_URL, PROFILE]]) })
    const many = Array.from({ length: 30 }, (_, i) => ruleList(`l${i}`, `List ${String(i).padStart(2, "0")}`, `site${i}.example\n`))
    seed(...many)
    seedSplit(many.map((l, i) => ruleView(`r${i}`, l.id, { kind: "block" })))
    const { page, close } = await open("split-routes/sr-tv", { width: WIDE })
    try {
      await main(page).getByRole("button", { name: "Add rule" }).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "URL or entries" }).fill(PROFILE_URL)
      await add.getByText("Home has room for 2 more rules; this adds 4", { exact: true }).waitFor()
      await add.getByRole("combobox", { name: "Proxy exit" }).click()
      await opened(page).getByRole("option").filter({ hasText: "All Aurora" }).first().click()
      assert.equal(await add.getByRole("button", { name: "Insert 4 rules", exact: true }).isDisabled(), true)
      assert.equal(await add.getByRole("button", { name: "Add lists only" }).isEnabled(), true, "its lists can still be added")
    } finally {
      await close()
    }
  })
})

describe("a subscription's URL", () => {
  test("shows its host before the eye shows the rest", async () => {
    const aurora = daemon.source("aurora")
    daemon.set({ sources: new Map([["aurora", { ...aurora, origin: { ...aurora.origin, host: "aurora.example" } }]]) })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Settings for Aurora" }).click()
      const settings = page.getByRole("dialog", { name: "Settings" })
      const url = settings.getByLabel("URL", { exact: true })
      assert.deepEqual([await url.getAttribute("placeholder"), await url.inputValue()], ["https://aurora.example/•••", ""], "no path or token until asked")
      await settings.getByRole("button", { name: "Show URL" }).click()
      await until(async () => (await url.inputValue()) === "https://aurora.example/sub", "the eye shows the stored URL")
    } finally {
      await close()
    }
  })
})

describe("a split route's rule lists", () => {
  test("a new split route with no list to show yet holds a quiet placeholder whose New rule list opens Add rule list, and what it adds fills the rule", async () => {
    const { page, close } = await open("split-route/new", { width: WIDE })
    try {
      const insp = inspector(page)
      await insp.getByRole("heading", { name: "No rule list yet" }).waitFor()
      await insp.getByRole("button", { name: "New rule list" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "URL or entries" }).fill("fresh.example")
      await add.getByRole("button", { name: "Add", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await insp.getByRole("heading", { name: "fresh.example", exact: true }).waitFor()
      await until(async () => (await listOfRule(page, 1).innerText()) === "fresh.example", "the rule has it")
    } finally {
      await close()
    }
  })

  test("Add rule is a plain ghost row across the card, and says so at the 32-rule limit", async () => {
    const many = Array.from({ length: 32 }, (_, i) => ruleList(`l${i}`, `List ${String(i).padStart(2, "0")}`, `site${i}.example\n`))
    seed(...many)
    seedSplit([ruleView("r0", "l0", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      const row = main(page).locator("button[data-add-rule]")
      await row.getByText("Add rule", { exact: true }).waitFor()
      assert.equal(await row.getAttribute("data-variant"), "ghost", "the stock ghost Button")
      assert.equal(await row.evaluate((el) => el.matches(".border-dashed") || el.querySelector(".border-dashed") !== null), false, "no dashed frame")
      assert.equal(await row.evaluate((el) => el.getBoundingClientRect().height), 36)
      daemon.changeSplitRoute("sr-tv", { rules: many.map((l, i) => ({ id: `r${i}`, list: l.id, exit: { kind: "block" } })) })
      await row.getByText("32-rule limit reached", { exact: true }).waitFor()
      assert.equal(await row.isDisabled(), true)
      assert.equal(await row.locator("svg").count(), 0, "no + icon at the 32-rule limit")
    } finally {
      await close()
    }
  })

  test("a rule's row opens its list in the docked inspector beside the draft, which keeps its edits, and a list's Save is no split route's", async () => {
    seed(US, bundle({ ...STREAMING, state: { ...STREAMING.state, failureCode: "missing_tag", missingTags: ["youtube"] } }))
    seedSplit([ruleView("r1", "us", { kind: "block" }), ruleView("r2", "streaming", { kind: "direct" })])
    const { page, close } = await open("split-routes/sr-tv", { width: WIDE })
    try {
      const line = ruleAt(page, 2).locator("[data-slot=rule-trouble]")
      assert.equal(await line.getAttribute("data-tone"), "warn")
      assert.equal(await line.innerText(), "Missing tag: youtube")
      assert.equal(await ruleAt(page, 1).locator("[data-slot=rule-trouble]").count(), 0, "a healthy list has none")
      const insp = inspector(page)
      await insp.getByRole("heading", { name: "Streaming", exact: true }).waitFor()
      await exitOfRule(page, 1).click()
      await opened(page).getByRole("option").filter({ hasText: "Direct" }).first().click()
      await ruleAt(page, 1).locator("[data-slot=rule-line]").click()
      await insp.getByRole("heading", { name: "US streaming", exact: true }).waitFor()
      await insp.getByRole("button", { name: "Edit", exact: true }).click()
      const edit = dialog(page, "Edit entries")
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) === "video.example\n1.1.1.1/32\n", "the list's text")
      await text.fill("video.example\n1.1.1.1/32\nmusic.example\n")
      await edit.getByRole("button", { name: "Save list", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      await until(() => requests("PUT", "api/rule-lists/us").length === 1, "the list saved")
      assert.equal(JSON.parse(requests("PUT", "api/rule-lists/us").at(-1).body).origin.text, "video.example\n1.1.1.1/32\nmusic.example\n")
      assert.equal(new URL(page.url()).pathname, `${BASE}split-routes/sr-tv`, "the page stays")
      assert.equal(await exitOfRule(page, 1).innerText(), "Direct", "the draft keeps its edit")
      assert.equal(await main(page).getByRole("button", { name: "Save", exact: true }).isEnabled(), true)
      assert.equal(requests("PUT", "api/split-routes/sr-tv").length, 0, "the list's Save is no split route's")
    } finally {
      await close()
    }
  })

  test("a bundle's or a profile's lists stand under its name in the picker, always open, short within it and whole on the rule, with no Add all, and a search that could start a list starts one in the inspector", async () => {
    seed(US, bundle(), profile())
    seedSplit([ruleView("r1", "us", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv", { width: WIDE })
    try {
      await main(page).getByRole("button", { name: "Add rule" }).click()
      const menu = opened(page)
      const heading = menu.locator("[cmdk-group-heading]").filter({ hasText: /^RoscomVPN/ })
      await heading.waitFor()
      assert.equal((await heading.innerText()).replace(/\s+/g, " "), "RoscomVPN 3 lists", "its name and how many lists it holds head its section")
      assert.equal(await menu.getByRole("option", { name: /^RoscomVPN/ }).count(), 0, "a section's name is its heading, never a row to unfold")
      await menu.getByRole("option", { name: /^Proxy sites/ }).click()
      await until(async () => (await listOfRule(page, 2).innerText()) === "RoscomVPN · Proxy sites", "named whole on the rule")
      await listOfRule(page, 2).click()
      await opened(page).getByRole("option", { name: /^Proxy sites/ }).waitFor()
      assert.equal(await opened(page).getByRole("option", { name: /^Add all/ }).count(), 0, "an import is the inspector's")
      await opened(page).locator("[cmdk-input]").fill("stream")
      await opened(page).getByRole("option", { name: /^Streaming/ }).waitFor()
      await opened(page).locator("[cmdk-input]").fill("fresh.example")
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      assert.equal(await add.getByRole("textbox", { name: "URL or entries" }).inputValue(), "fresh.example", "what was searched for")
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "fresh.example")
      await add.getByRole("button", { name: "Add", exact: true }).click()
      await until(async () => (await listOfRule(page, 2).innerText()) === "fresh.example", "the rule asked from has it")
    } finally {
      await close()
    }
  })

  test("a list another rule holds is never used again by its URL, and the rule's own is its to use", async () => {
    seed(COMMUNITY, US)
    seedSplit([ruleView("r1", "community", { kind: "block" }), ruleView("r2", "us", { kind: "direct" })])
    const { page, close } = await open("split-routes/sr-tv", { width: WIDE })
    try {
      await listOfRule(page, 2).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      const text = add.getByRole("textbox", { name: "URL or entries" })
      await text.fill("https://lists.example/community")
      await add.getByText("Already in this split route", { exact: true }).waitFor()
      assert.equal(await add.getByRole("button", { name: "Use Community" }).count(), 0)
      assert.equal(await add.getByRole("button", { name: "Add", exact: true }).isDisabled(), true)
      await add.getByRole("button", { name: "Open Community", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await inspector(page).getByRole("heading", { name: "Community", exact: true }).waitFor()
      assert.match(page.url(), /inspect=community/, "Open Community moves the inspector to that list")
      await listOfRule(page, 1).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      await text.fill("https://lists.example/community")
      await add.getByText("Already added as Community", { exact: true }).waitFor()
      await add.getByRole("button", { name: "Use Community", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await inspector(page).getByRole("heading", { name: "Community", exact: true }).waitFor()
      assert.equal(await listOfRule(page, 1).innerText(), "Community", "the rule's own list is its to use")
    } finally {
      await close()
    }
  })

  test("each opening is on the list picked, highlighted, in the medium weight beside the violet check and in sight, with the search it was picked by gone", async () => {
    seed(US, profile())
    seedSplit([ruleView("r1", "us", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await listOfRule(page, 1).click()
      await opened(page).locator("[cmdk-input]").fill("Proxy sites")
      await opened(page).getByRole("option", { name: /^Proxy sites/ }).click()
      await until(async () => (await listOfRule(page, 1).innerText()) === "RoscomVPN · Proxy sites", "picked")
      await listOfRule(page, 1).click()
      const menu = opened(page)
      assert.equal(await menu.locator("[cmdk-input]").inputValue(), "", "the search it was picked by is gone")
      const current = menu.locator("[cmdk-item][data-current]")
      await until(async () => (await current.getAttribute("aria-selected")) === "true", "the list picked is highlighted")
      assert.deepEqual(await menu.locator("[cmdk-item][data-current]").allInnerTexts().then((t) => t.map((x) => x.split("\n")[0])), ["Proxy sites"], "it alone is current")
      const look = await current.evaluate((row) => {
        const check = row.querySelector("svg.lucide-check")
        const [list, at] = [row.closest("[cmdk-list]").getBoundingClientRect(), row.getBoundingClientRect()]
        return { weight: getComputedStyle(row).fontWeight, check: check !== null, inSight: at.top >= list.top && at.bottom <= list.bottom }
      })
      assert.equal(look.weight, "500", "medium weight")
      assert.ok(look.check, "its check stands in its lead")
      assert.ok(look.inSight, "scrolled into sight")
      assert.ok(await current.locator("svg.lucide-check").evaluate((svg) => svg.classList.contains("text-primary")), "the check is violet")
    } finally {
      await close()
    }
  })
})

/** How wide and tall a control takes a press, through its centre: its own box and its hit area, each pixel a press lands on it. */
function hitExtent(el) {
  const b = el.getBoundingClientRect()
  const [x, y] = [b.left + b.width / 2, b.top + b.height / 2]
  const hits = (dx, dy) => { const at = document.elementFromPoint(x + dx, y + dy); return at === el || el.contains(at) }
  const span = (step) => { let n = 0; for (let d = 0.5; d < 60 && hits(...step(d)); d += 1) n++; return n }
  return { w: span((d) => [-d, 0]) + span((d) => [d, 0]), h: span((d) => [0, -d]) + span((d) => [0, d]) }
}

/** Each run of words in a row with the WCAG contrast it has on the grounds under it, each ground composited in turn on a canvas the way
 * the screen paints them. */
function wordsContrast(row) {
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
  const over = (colour) => {
    paint.fillStyle = colour
    paint.fillRect(0, 0, 1, 1)
    return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3)
  }
  const lum = (rgb) => {
    const [r, g, b] = rgb.map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const inks = [...row.querySelectorAll("*")].filter((el) => el.checkVisibility() && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim() !== ""))
  return inks.map((el) => {
    const grounds = []
    for (let at = el; at; at = at.parentElement) grounds.unshift(getComputedStyle(at).backgroundColor)
    let under = over("#fff")
    for (const g of grounds) under = over(g)
    const ground = lum(under)
    const ink = lum(over(getComputedStyle(el).color))
    const words = el.textContent.trim().slice(0, 30)
    return [words, Math.round(((Math.max(ground, ink) + 0.05) / (Math.min(ground, ink) + 0.05)) * 100) / 100]
  })
}
