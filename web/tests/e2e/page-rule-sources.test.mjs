// The page end to end against the fake daemon: rule sources and their lists in Rule lists' always-open sections, the docked list
// inspector that edits them and adds new ones, a routing profile's one import ending, and the split route editor's list picker.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { PROFILE, pickedList, remoteRuleList, ruleList, ruleSource, ruleView, seedRules, slotView, splitRouteView } from "./fake-daemon.mjs"
import { BASE, daemon, open, opened, requests, servePage, toast, until } from "./page-harness.mjs"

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
/** A bundle's or a profile's section, by its name. */
const section = (page, name) => library(page).getByRole("region", { name, exact: true })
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
/** Opens the inspector's new list's pane from Rule lists' toolbar. */
const openAdd = async (page) => {
  await library(page).getByRole("button", { name: "Add rule list" }).click()
  await inspector(page).getByRole("heading", { name: "New rule list" }).waitFor()
  return inspector(page)
}
/** Shows a list of Rule lists in the inspector, by its row. */
const inspect = async (page, name, heading = name) => {
  await listRow(page, name).getByRole("button").first().click()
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

describe("Rule lists, in always-open sections", () => {
  test("pasted lists and single URLs are one section, each bundle and profile one of its own whose lists are always under it, short, and a search keeps a header over the lists it finds", async () => {
    seed(US, COMMUNITY, bundle(), profile())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const plain = library(page).getByRole("region", { name: "Lists", exact: true })
      await plain.locator("li[data-list]").first().waitFor()
      assert.deepEqual(await plain.locator("li[data-list]").evaluateAll((all) => all.map((li) => li.dataset.list)), ["community", "us"], "by name")
      await section(page, "geosite.dat").getByText("Bundle", { exact: true }).waitFor()
      await section(page, "geosite.dat").getByText("cdn.example/v2fly/geosite.dat", { exact: true }).waitFor()
      assert.equal(await section(page, "geosite.dat").locator("li[data-list]").count(), 1, "a bundle's list stands under it with no fold")
      const roscom = section(page, "RoscomVPN")
      await roscom.getByText("Profile", { exact: true }).waitFor()
      await roscom.getByText("Block → Proxy → Direct · Everything else Proxy", { exact: true }).waitFor()
      assert.deepEqual(await roscom.locator("li[data-list] [data-slot=item-title] > .truncate").allInnerTexts(), ["Block sites", "Proxy sites", "Direct IPs"], "a profile's lists short, in the order they match")
      await roscom.locator("li[data-list]").filter({ hasText: "Proxy sites" }).getByText("New", { exact: true }).waitFor()
      const search = library(page).getByRole("textbox", { name: "Search rule lists" })
      await search.fill("stream")
      await until(async () => (await library(page).locator("li[data-list]").count()) === 2, "US streaming and Streaming")
      assert.equal(await section(page, "RoscomVPN").count(), 0, "a profile none of whose lists match goes")
      await section(page, "geosite.dat").locator("li[data-list]").filter({ hasText: "Streaming" }).waitFor()
      await search.fill("nothing at all")
      await library(page).getByText("No match", { exact: true }).waitFor()
      await library(page).getByRole("button", { name: "Clear", exact: true }).click()
      assert.equal(await search.inputValue(), "")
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
      await section(page, "geosite.dat").getByRole("button", { name: /^geosite\.dat/ }).click()
      await insp.getByRole("heading", { name: "geosite.dat", exact: true }).waitFor()
      assert.match(page.url(), /inspect=source%3Ageo|inspect=source:geo/)
      await insp.getByRole("button", { name: "Add list" }).waitFor()
      const attention = library(page).getByRole("button", { name: "Needs attention (2)" })
      await attention.click()
      assert.equal(await attention.getAttribute("aria-pressed"), "true")
      await until(async () => (await library(page).locator("li[data-list]").count()) === 2, "Community and Streaming")
      assert.equal(await listRow(page, "US streaming").count(), 0)
      assert.equal(await section(page, "RoscomVPN").count(), 0)
      await attention.click()
      await listRow(page, "US streaming").waitFor()
    } finally {
      await close()
    }
  })

  test("a bundle's Add list opens the new list's pane on its tags, read by the bundle's id, and makes its list", async () => {
    seed(bundle())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await section(page, "geosite.dat").getByRole("button", { name: "Add list" }).click()
      const add = inspector(page)
      await add.getByRole("heading", { name: "Add list to geosite.dat" }).waitFor()
      assert.match(page.url(), /inspect=new&into=geo/)
      await tagBox(add, "google").click()
      assert.equal(await add.getByRole("textbox", { name: "List name" }).inputValue(), "Google")
      assert.deepEqual(sent("POST", "api/rule-sources/inspect"), { sourceId: "geo" }, "read by its id, its URL never sent")
      await add.getByRole("button", { name: "Add list", exact: true }).click()
      await add.getByRole("heading", { name: "Google", exact: true }).waitFor()
      assert.deepEqual(sent("PUT", "api/rule-lists"), { name: "Google", origin: { kind: "from", sourceId: "geo", pick: { kind: "tags", tags: ["google"] } } })
      await section(page, "geosite.dat").locator("li[data-list]").filter({ hasText: "Google" }).waitFor()
    } finally {
      await close()
    }
  })

  test("a bundle list its bundle lacks a tag of says so, on its header too, and the inspector takes the tag off in one press and saves", async () => {
    seed(bundle({ ...STREAMING, state: { ...STREAMING.state, failureCode: "missing_tag", missingTags: ["youtube"] } }))
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      await section(page, "geosite.dat").getByText("Missing tag: youtube").first().waitFor()
      await listRow(page, "Streaming").getByText("Missing tag: youtube", { exact: true }).waitFor()
      const insp = await inspect(page, "Streaming")
      await insp.locator("[data-slot=trouble]").getByText("Missing tag: youtube").waitFor()
      await insp.getByRole("button", { name: "Remove missing tag" }).click()
      await insp.getByRole("button", { name: "Save list", exact: true }).click()
      await until(() => requests("PUT", "api/rule-lists/streaming").length === 1, "the list is saved")
      assert.deepEqual(sent("PUT", "api/rule-lists/streaming").origin.pick, { kind: "tags", tags: ["netflix"] })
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
      await section(page, "geosite.dat").getByRole("button", { name: "Add list" }).click()
      const add = inspector(page)
      const failure = add.getByRole("alert").filter({ hasText: /^Couldn't read the URL: / })
      await failure.waitFor()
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
      const text = insp.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue().catch(() => "")) === "video.example\n1.1.1.1/32\n", "the list's text")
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
      await insp.getByText(/^Profile list · RoscomVPN · Proxy sites/).waitFor()
      assert.equal(await insp.getByRole("button", { name: "Delete", exact: true }).count(), 0, "a profile's list goes only as its bucket does")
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
      await insp.getByRole("button", { name: "Delete", exact: true }).click()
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

  test("a profile's header offers Create split route, which opens a new split route of it, and none while it has no list to match on", async () => {
    seed(profile())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const head = section(page, "RoscomVPN")
      const [words, make] = await Promise.all([head.locator("[data-slot=item-content]").first().boundingBox(), head.getByRole("button", { name: "Create split route" }).boundingBox()])
      assert.ok(make.x >= words.x + words.width && make.y < words.y + words.height, `Create split route stands beside the header's words: ${JSON.stringify({ words, make })}`)
      /* The header's press is stretched over it: a press on its routing order, not its name, shows the profile. */
      const order = await head.getByText("Block → Proxy → Direct · Everything else Proxy", { exact: true }).boundingBox()
      assert.equal(new URL(page.url()).search, "", "nothing asked yet")
      await page.mouse.click(order.x + order.width / 2, order.y + order.height / 2)
      await until(() => /inspect=source(%3A|:)roscom/.test(page.url()), "the press asks for the profile")
      await inspector(page).getByRole("heading", { name: "RoscomVPN", exact: true }).waitFor()
      await head.getByRole("button", { name: "Create split route" }).click()
      await until(() => fromProfileOf(page) === "roscom", "a new split route of the profile opens")
      await main(page).getByRole("textbox", { name: "Name of RoscomVPN" }).waitFor()
    } finally {
      await close()
    }
    seed(profile({ ...BLOCK, domainCount: 0 }, { ...PROXY, state: { ...PROXY.state, removedUpstream: true } }))
    const again = await open("rule-lists", { width: WIDE })
    try {
      const make = section(again.page, "RoscomVPN").getByRole("button", { name: "Create split route" })
      await make.waitFor()
      assert.equal(await make.isDisabled(), true)
      assert.equal(await make.getAttribute("title"), "No lists in this profile have entries yet")
    } finally {
      await again.close()
    }
  })

  test("a dirty list holds the inspector where it is: its bar's Discard moves on, Save list saves and then moves on, and × stays", async () => {
    seed(US, COMMUNITY)
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const insp = await inspect(page, "US streaming")
      const text = insp.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("video.example\nmusic.example\n")
      await listRow(page, "Community").getByRole("button").first().click()
      const bar = insp.locator("[data-slot=inspector-guard]")
      await bar.getByText("Unsaved changes to US streaming", { exact: true }).waitFor()
      assert.match(page.url(), /inspect=us/, "the selection holds")
      await bar.getByRole("button", { name: "Keep editing" }).click()
      await bar.waitFor({ state: "detached" })
      assert.equal(await text.inputValue(), "video.example\nmusic.example\n")
      await listRow(page, "Community").getByRole("button").first().click()
      await bar.getByRole("button", { name: "Save list" }).click()
      await insp.getByRole("heading", { name: "Community", exact: true }).waitFor()
      assert.equal(daemon.ruleList("us").text, "video.example\nmusic.example\n", "saved, then moved on")
      await inspect(page, "US streaming")
      await text.fill("other.example\n")
      await listRow(page, "Community").getByRole("button").first().click()
      await bar.getByRole("button", { name: "Discard" }).click()
      await insp.getByRole("heading", { name: "Community", exact: true }).waitFor()
      assert.equal(requests("PUT", "api/rule-lists/us").length, 1, "Discard sends nothing")
      assert.equal(await page.getByRole("alertdialog").count(), 0, "no dialog asked")
    } finally {
      await close()
    }
  })

  test("at 390px a bundle's header keeps its name and its trouble readable, a list's row pushes the inspector, and Back returns", async () => {
    seed(bundle({ ...STREAMING, state: { ...STREAMING.state, failureCode: "missing_tag", missingTags: ["youtube"] } }))
    const { page, close } = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      const head = section(page, "geosite.dat")
      const nameBox = await head.locator('[title="geosite.dat"]').boundingBox()
      assert.ok(nameBox && nameBox.width >= 50, `bundle name stays readable at 390px (got ${nameBox?.width})`)
      const [words, add] = await Promise.all([head.locator("[data-slot=item-content]").first().boundingBox(), head.getByRole("button", { name: "Add list" }).boundingBox()])
      assert.ok(add.y >= words.y + words.height - 1 && add.x <= words.x + 1, `Add list goes start-aligned under the header's words: ${JSON.stringify({ words, add })}`)
      const heights = await library(page).locator("[data-slot=item]").evaluateAll((rows) => rows.map((r) => r.getBoundingClientRect().height))
      assert.ok(heights.length > 0 && heights.every((h) => h >= 44), `every row is 44 px tall under a finger: ${heights}`)
      assert.equal(await inspector(page).isVisible(), false, "nothing pushed yet")
      await listRow(page, "Streaming").getByRole("button").first().click()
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

  test("Escape closes the pushed inspector when clean, and opens then dismisses the guard bar when dirty", async () => {
    seed(US, COMMUNITY)
    const { page, close } = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      const rowBtn = listRow(page, "US streaming").getByRole("button").first()
      await rowBtn.click()
      await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
      await page.keyboard.press("Escape")
      await library(page).waitFor()
      assert.doesNotMatch(page.url(), /inspect=/, "clean Escape clears ?inspect=")
      assert.equal(await inspector(page).isVisible(), false)
      await until(async () => page.evaluate(() => document.activeElement?.closest("li[data-list]")?.textContent?.includes("US streaming") ?? false), "focus returns to the row")
      await rowBtn.click()
      const text = inspector(page).getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "entries loaded")
      await text.fill("video.example\nmusic.example\n")
      await inspector(page).locator("[data-back]").focus()
      await page.keyboard.press("Escape")
      const bar = inspector(page).locator("[data-slot=inspector-guard]")
      await bar.getByText("Unsaved changes to US streaming", { exact: true }).waitFor()
      assert.match(page.url(), /inspect=us/, "dirty Escape keeps ?inspect=")
      await page.keyboard.press("Escape")
      await bar.waitFor({ state: "detached" })
      assert.match(page.url(), /inspect=us/, "second Escape keeps editing")
    } finally {
      await close()
    }
  })

  test("Add rule list lands the keys in its entries under a mouse, where Escape is its back bar, and on its Back under a finger", async () => {
    seed(US)
    const { page, close } = await open("rule-lists", { width: 1280, height: 900 })
    try {
      const add = library(page).getByRole("button", { name: "Add rule list" })
      let pane = await openAdd(page)
      const text = pane.locator("[data-slot=new-list-pane] textarea")
      await until(async () => text.evaluate((el) => el === document.activeElement), "the entries take the keys")
      await page.keyboard.press("Escape")
      await until(async () => !/inspect=/.test(page.url()), "clean Escape clears ?inspect=")
      await until(async () => add.evaluate((el) => el === document.activeElement), "Add rule list takes the keys again")
      pane = await openAdd(page)
      await until(async () => text.evaluate((el) => el === document.activeElement), "the entries take the keys again")
      await page.keyboard.type("video.example")
      assert.equal(await text.inputValue(), "video.example", "typing goes into the entries")
      await page.keyboard.press("Escape")
      await pane.locator("[data-slot=inspector-guard]").waitFor()
      assert.match(page.url(), /inspect=new/, "dirty Escape keeps the pane")
      assert.equal(await text.inputValue(), "video.example", "and its draft")
    } finally {
      await close()
    }
    const phone = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      const pane = await openAdd(phone.page)
      await until(async () => pane.locator("[data-back]").evaluate((el) => el === document.activeElement), "Back takes the keys, so no keyboard comes up")
    } finally {
      await phone.close()
    }
  })

  test("a 503 on guard-bar Save list surfaces Server error (HTTP 503) and Retry inside the guard bar alone", async () => {
    seed(US, COMMUNITY)
    const { page, close } = await open("rule-lists", { width: WIDE, clock: true })
    try {
      const insp = await inspect(page, "US streaming")
      const text = insp.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("video.example\nmusic.example\n")
      await page.route("**/api/rule-lists/us", (r) => (r.request().method() === "PUT" ? r.fulfill({ status: 503, contentType: "text/plain", body: "busy" }) : r.continue()))
      await listRow(page, "Community").getByRole("button").first().click()
      const bar = insp.locator("[data-slot=inspector-guard]")
      await bar.getByRole("button", { name: "Save list" }).click()
      for (let i = 0; i < 34; i++) {
        await page.clock.runFor(500)
        await page.waitForTimeout(10)
      }
      await bar.getByText("Server error (HTTP 503)", { exact: true }).waitFor()
      await bar.getByRole("button", { name: "Retry", exact: true }).waitFor()
      assert.equal(await insp.getByRole("button", { name: "Retry", exact: true }).count(), 1, "exactly one Retry, inside the guard bar")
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

  test("a guard bar Save shows progress while out, hides duplicate footer actions, lands with no console errors, and keeps focus off the body", async () => {
    seed(US, COMMUNITY)
    const { page, close } = await open("rule-lists", { width: WIDE, clock: true })
    const errors = []
    page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
    page.on("pageerror", (e) => errors.push(String(e)))
    try {
      const insp = await inspect(page, "US streaming")
      const text = insp.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("video.example\nmusic.example\n")
      await listRow(page, "Community").getByRole("button").first().click()
      const bar = insp.locator("[data-slot=inspector-guard]")
      await bar.getByText("Unsaved changes to US streaming", { exact: true }).waitFor()
      const footer = insp.locator("[data-slot=inspector-footer]")
      assert.equal(await footer.getByRole("button", { name: "Save list" }).count(), 0, "footer drops duplicate Save while guard bar is up")
      assert.equal(await footer.getByRole("button", { name: "Discard" }).count(), 0, "footer drops duplicate Discard while guard bar is up")
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/rule-lists/us", async (r) => {
        if (r.request().method() === "PUT") await held
        await r.continue()
      })
      await bar.getByRole("button", { name: "Save list" }).click()
      const guardSave = bar.getByRole("button", { name: "Save list" })
      await until(async () => (await guardSave.getAttribute("aria-busy")) === "true", "guard Save stays mounted and busy")
      await page.clock.fastForward(1_200)
      await bar.getByText("Still saving…", { exact: true }).waitFor()
      release()
      await insp.getByRole("heading", { name: "Community", exact: true }).waitFor()
      await until(() => page.evaluate(() => document.activeElement !== document.body), "focus lands on the inspector instead of body")
      assert.deepEqual(errors, [], "no router or console errors on guard Save")
    } finally {
      await close()
    }
  })

  test("multi-client footer notice opens above Save, pressed Needs attention reads 4.5:1 in both themes, and Clear on New rule list focuses the field", async () => {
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
      const text = insp.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) !== "", "its text")
      await text.fill("video.example\nextra.example\n")
      const footer = insp.locator("[data-slot=inspector-footer]")
      const notice = footer.getByRole("button", { name: /Saving interrupts Apple TV and Living room/ })
      await notice.waitFor()
      assert.equal((await notice.innerText()).trim(), "Saving interrupts 2 clients")
      await notice.click()
      const card = page.locator("[data-radix-popper-content-wrapper]").first()
      await card.getByText("Apple TV", { exact: true }).waitFor()
      await card.getByText("Living room", { exact: true }).waitFor()
      const [cardBox, saveBox] = [await card.boundingBox(), await footer.getByRole("button", { name: "Save list" }).boundingBox()]
      assert.ok(cardBox.y + cardBox.height <= saveBox.y + 1, `client card opens above Save (card bottom ${cardBox.y + cardBox.height} vs save top ${saveBox.y})`)
      await footer.getByRole("button", { name: "Discard" }).click()

      const add = await openAdd(page)
      const box = add.getByRole("textbox", { name: "URL or entries" })
      await box.fill("example.com")
      await add.getByRole("button", { name: "Clear" }).click()
      await until(() => box.evaluate((el) => el === document.activeElement), "Clear returns focus to URL or entries field")
    } finally {
      await close()
    }
  })
})

describe("the new list's pane", () => {
  test("a happ:// or incy:// deeplink is refused as it is typed, with nothing sent", async () => {
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const add = inspector(page)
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
      const add = inspector(page)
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
      const add = inspector(page)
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
      await add.getByRole("heading", { name: "Video", exact: true }).waitFor()
      const body = sent("PUT", "api/rule-sources")
      assert.deepEqual([body.name, body.initial], ["Geo", { kind: "bundle", listName: "Video", tags: ["netflix", "youtube"] }])
      await section(page, "Geo").locator("li[data-list]").filter({ hasText: "Video" }).waitFor()
    } finally {
      await close()
    }
  })

  test("a URL added already offers another list of its bundle, or opens the list of a single URL", async () => {
    seed(COMMUNITY, bundle())
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const add = await openAdd(page)
      const text = add.getByRole("textbox", { name: "URL or entries" })
      await text.fill(GEO_URL)
      await add.getByText("Already added as geosite.dat", { exact: true }).waitFor()
      await add.getByRole("button", { name: "Add a list to geosite.dat" }).click()
      await add.getByRole("heading", { name: "Add list to geosite.dat" }).waitFor()
      await openAdd(page)
      await text.fill("https://lists.example/community")
      await add.getByText("Already added as Community", { exact: true }).waitFor()
      assert.equal(await add.getByRole("button", { name: "Add", exact: true }).isDisabled(), true)
      await add.getByRole("button", { name: "Open Community" }).click()
      await add.getByRole("heading", { name: "Community", exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("a single URL's list shown whole needs its URL: cleared, it says so and Save list waits", async () => {
    seed(COMMUNITY)
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const edit = inspector(page)
      await edit.getByRole("heading", { name: "Community", exact: true }).waitFor()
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
      const add = inspector(page)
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

  test("Add N lists alone adds them and says so in the pane, with the profile a press away", async () => {
    daemon.set({ listProfiles: new Map([[PROFILE_URL, PROFILE]]) })
    const { page, close } = await open("rule-lists", { width: WIDE })
    try {
      const add = inspector(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(PROFILE_URL)
      await add.getByRole("button", { name: "Add 4 lists", exact: true }).click()
      await add.getByText("RoscomVPN added · 4 lists", { exact: true }).waitFor()
      assert.equal(await toast(page, "RoscomVPN added").count(), 0, "no toast says it again")
      await add.getByRole("button", { name: "View RoscomVPN" }).click()
      await add.getByRole("heading", { name: "RoscomVPN", exact: true }).waitFor()
      await section(page, "RoscomVPN").waitFor()
    } finally {
      await close()
    }
  })

  test("added over a split route's rule, Insert puts its rules where the rule was in their order, its proxy picked once, the room checked before the press, and Undo takes them out of the draft alone", async () => {
    daemon.set({ listProfiles: new Map([[PROFILE_URL, PROFILE]]) })
    seed(US)
    seedSplit([ruleView("r1", "us", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv", { width: WIDE })
    try {
      await main(page).getByRole("button", { name: "Add rule" }).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = inspector(page)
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
      await add.getByText("Inserted 4 rules", { exact: true }).waitFor()
      const names = await Promise.all([1, 2, 3, 4, 5].map((n) => listOfRule(page, n).innerText()))
      assert.deepEqual(names, ["US streaming", "RoscomVPN · Block sites", "RoscomVPN · Proxy sites", "RoscomVPN · Direct sites", "RoscomVPN · Direct IPs"])
      const exits = await Promise.all([2, 3, 4, 5].map((n) => exitOfRule(page, n).innerText()))
      assert.deepEqual(exits, ["Block", "All Aurora", "Direct", "Direct"])
      await add.getByRole("button", { name: "Undo" }).click()
      await until(async () => (await main(page).locator("[data-rule]").count()) === 2, "the draft back to its rule and the one it asked from")
      await add.getByText("Insert undone · the lists stay in Rule lists", { exact: true }).waitFor()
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
    const { page, close } = await open("split-routes/sr-tv?inspect=new", { width: WIDE })
    try {
      const add = inspector(page)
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
      const text = insp.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) === "video.example\n1.1.1.1/32\n", "the list's text")
      await text.fill("video.example\n1.1.1.1/32\nmusic.example\n")
      await insp.getByRole("button", { name: "Save list", exact: true }).click()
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
      const add = inspector(page)
      await add.getByRole("heading", { name: "New rule list" }).waitFor()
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
      const add = inspector(page)
      const text = add.getByRole("textbox", { name: "URL or entries" })
      await text.fill("https://lists.example/community")
      await add.getByText("Already in this split route", { exact: true }).waitFor()
      assert.equal(await add.getByRole("button", { name: "Use Community" }).count(), 0)
      assert.equal(await add.getByRole("button", { name: "Add", exact: true }).isDisabled(), true)
      await add.getByRole("button", { name: "Open Community", exact: true }).click()
      await add.getByRole("heading", { name: "Community", exact: true }).waitFor()
      assert.match(page.url(), /inspect=community/, "Open Community moves the inspector to that list")
      await listOfRule(page, 1).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      await text.fill("https://lists.example/community")
      await add.getByText("Already added as Community", { exact: true }).waitFor()
      await add.getByRole("button", { name: "Use Community", exact: true }).click()
      await add.getByRole("heading", { name: "Community", exact: true }).waitFor()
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
