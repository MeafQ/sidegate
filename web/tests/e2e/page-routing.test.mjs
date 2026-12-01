// The page end to end against the fake daemon: rule lists, first-class split routes, All servers, and how sure Stability is.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, pickedList, remoteRuleList, ruleList, ruleSource, ruleView, seedRules, server, slotView, splitRouteView } from "./fake-daemon.mjs"
import { BASE, board, card, daemon, dot, nav, open, opened, readsAnswered, requests, rowOf, rule, servePage, shownWords, tile, toast, toneOf, until } from "./page-harness.mjs"

servePage()

const GROUP = { kind: "group", group: "all-aurora" }
const US = ruleList("us", "US streaming", "video.example\n1.1.1.1/32\n")
const COMMUNITY = remoteRuleList("community", "Community", { entries: 1500 })
const ADS = ruleList("ads", "Ads", "ads.example\n")
/** Community as a list whose first read failed: its source never worked, and it holds nothing. */
const NEVER_LOADED = remoteRuleList("community", "Community", { entries: 0, state: { updatedAt: null }, source: { fetch: { outcome: "failed", updatedAt: null, failures: 1, failureCode: "timeout" } } })
const seedLists = (...lists) => daemon.set(seedRules(...lists))

/** Seeds Apple TV pointing at split route `sr-tv` ("Home"), beside EU on All Aurora. */
const seedSplit = (rules = [], { def = { kind: "direct" }, name = "Home", slotPatch = {}, attach = true } = {}) => {
  seedLists(US, COMMUNITY, ADS)
  const srRules = rules.map(({ id, list, exit }) => ({ id, list, exit }))
  const sr = splitRouteView("sr-tv", 1, { name, default: def, rules: srRules }, attach ? ["tv"] : [])
  const splits = new Map([["sr-tv", sr]])
  const tvInput = attach ? { name: "Apple TV", exit: { kind: "split", split: "sr-tv" }, default: def, rules } : { name: "Apple TV", exit: def }
  const tv = { ...slotView("tv", 1, tvInput, splits), createdAt: new Date(Date.now() + 60_000).toISOString(), ...slotPatch }
  daemon.set({ splitRoutes: splits, slots: new Map([["eu", daemon.slot("eu")], ["tv", tv]]) })
}
/** The second source, whose servers join Aurora's. */
const addSecondSource = () => daemon.addAcme()

const main = (page) => page.locator("[data-slot=main]")
const ruleAt = (page, n) => main(page).getByRole("listitem", { name: `Rule ${n}`, exact: true })
const splitLine = (page) => tile(page, "Apple TV").locator("[data-slot=split-state]")
const routes = (page) => page.locator("[data-slot=split-routes]")
const routeRows = (page) => routes(page).locator("[data-slot=split-route-row]").evaluateAll((all) => all.map((r) => r.textContent.replace(/\s+/g, " ").trim()))
const pickList = async (page, n, name) => {
  await ruleAt(page, n).getByRole("combobox", { name: `Rule list of rule ${n}` }).click()
  await opened(page).getByRole("option").filter({ hasText: name }).click()
}
const pickExit = async (page, n, name) => {
  await ruleAt(page, n).getByRole("combobox", { name: `Exit of rule ${n}` }).click()
  await opened(page).getByRole("option").filter({ hasText: name }).first().click()
}
const save = (page) => main(page).getByRole("button", { name: "Save", exact: true })
const createBtn = (page) => main(page).getByRole("button", { name: "Create", exact: true })
const srPuts = (id = "sr-tv") => requests("PUT", `api/split-routes/${id}`)
const srSent = (n = -1, id = "sr-tv") => JSON.parse(srPuts(id).at(n).body)
const slotPuts = (id = "tv") => requests("PUT", `api/slots/${id}`)
const slotSent = (n = -1, id = "tv") => JSON.parse(slotPuts(id).at(n).body)
/** The docked list inspector, and the page beside it. */
const inspector = (page) => page.getByRole("complementary", { name: "List inspector" })
const library = (page) => page.locator("[data-slot=inspected]")
const listRow = (page, name) => library(page).locator("li[data-list]").filter({ hasText: name })
/** Shows a list of Rule lists in the inspector, by its row. */
const inspect = async (page, name) => {
  await listRow(page, name).getByRole("link").first().click()
  await inspector(page).getByRole("heading", { name, exact: true }).waitFor()
}
const discards = (page) => page.getByRole("alertdialog", { name: /^Discard changes( to .+)?\?$/ })
/** A dialog open over the page, by its title. */
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true })
/** Presses `key` and waits two frames: a rule picked up by its grip measures the rules it can pass a frame after. */
const press = async (page, key) => {
  await page.keyboard.press(key)
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
}
/** An item of the rule's ⋯ menu that is open, not one still closing. */
const menuItem = (page, name) => page.locator("[role=menu][data-state=open]").getByRole("menuitem", { name, exact: true })

describe("rule lists", () => {
  test("Rule lists opens from the sidebar, empty and one column with no inspector, and an add of pasted entries in its dialog shows the list, named of its first entry, its refused line named as the daemon names it", async () => {
    const { page, close } = await open("")
    try {
      await nav(page).getByRole("link", { name: "Rule lists", exact: true }).click()
      await page.getByRole("heading", { name: "Rule lists", level: 1 }).waitFor()
      await library(page).getByText("No rule lists", { exact: true }).waitFor()
      assert.equal(await inspector(page).count(), 0, "nothing to inspect, so no inspector and no track kept for it")
      await library(page).getByRole("button", { name: "Add rule list" }).click()
      const add = dialog(page, "Add rule list")
      const text = add.getByRole("textbox", { name: "URL or entries" })
      assert.equal(await text.getAttribute("placeholder"), "https://…\nexample.com\n1.1.1.1/32")
      const press = add.getByRole("button", { name: "Add", exact: true })
      await text.fill("video.example\n10.0.0.1\n")
      await add.getByRole("img", { name: "2 entries" }).waitFor()
      assert.equal(await add.getByRole("radio", { name: "6h" }).count(), 0, "no refresh for pasted entries")
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "video.example +1", "named of its first entry")
      await press.click()
      await add.getByText("Private IP range on line 2", { exact: true }).waitFor()
      await add.getByRole("textbox", { name: "Name" }).fill("US streaming")
      await text.fill("video.example\n1.1.1.1/32\n")
      await press.click()
      await add.waitFor({ state: "detached" })
      await inspector(page).getByRole("heading", { name: "US streaming", exact: true }).waitFor()
      await listRow(page, "US streaming").waitFor()
      assert.equal(new URL(page.url()).pathname, `${BASE}rule-lists`)
      const [made] = daemon.log().filter((r) => r.method === "PUT" && r.path === `${BASE}api/rule-lists` && r.status === 200)
      assert.deepEqual([made.ifNoneMatch, JSON.parse(made.body)], ["*", { name: "US streaming", origin: { kind: "manual", text: "video.example\n1.1.1.1/32\n" } }])
      assert.match(await nav(page).getByRole("link", { name: /^Rule lists/ }).innerText(), /Rule lists\s+1/, "counted from one")
      assert.match((await inspector(page).innerText()).replace(/\s+/g, " "), /Matches Domains 1 IPv4 \/ CIDR 1 Skipped 0/)
      await inspector(page).getByText("Manual list", { exact: true }).waitFor()
      assert.equal(await listRow(page, "US streaming").locator("[data-slot=item-description]").count(), 0, "a well list's row says only its name and entries")
    } finally {
      await close()
    }
  })

  test("an add of a URL reads it first, says what it holds, refuses broken or binary URLs without storing a list, and shows the list made", async () => {
    seedLists(US)
    const { page, close } = await open("rule-lists")
    try {
      await library(page).getByRole("button", { name: "Add rule list" }).click()
      const add = dialog(page, "Add rule list")
      const text = add.getByRole("textbox", { name: "URL or entries" })
      const name = add.getByRole("textbox", { name: "Name" })
      const press = add.getByRole("button", { name: "Add", exact: true })
      await text.fill("http://lists.example/a")
      await add.getByText("Must start with https://", { exact: true }).waitFor()
      daemon.set({ listFetchAnswer: "http_404" })
      await text.fill("https://lists.example/broken")
      await add.getByRole("img", { name: "URL" }).waitFor()
      await add.getByText("Couldn't read the URL: HTTP 404", { exact: true }).waitFor()
      assert.equal(await press.isDisabled(), true, "nothing is added of a URL that can't be read")
      daemon.set({ listFetchAnswer: null })
      await add.getByRole("button", { name: "Retry" }).click()
      await add.getByRole("status").filter({ hasText: "Single list · 2 entries" }).waitFor()
      assert.equal(await add.getByRole("radio", { name: "6h" }).getAttribute("aria-checked"), "true", "six hours unless another is picked")
      await add.getByRole("radio", { name: "12h" }).click()
      assert.equal(await name.inputValue(), "broken", "named of its file")
      await name.fill("us STREAMING")
      await add.getByText("Name in use", { exact: true }).waitFor()
      await name.fill("Community")
      daemon.set({ listFetchAnswer: "unknown_format" })
      await press.click()
      await add.getByText("Not a readable rule list", { exact: true }).waitFor()
      assert.equal(await listRow(page, "Community").count(), 0, "a failing URL creates no zero-entry list")
      daemon.set({ listFetchAnswer: null, listFetchCounts: { domainCount: 1500, ipCount: 40, skipped: 2000 } })
      await text.fill("https://lists.example/a")
      await add.getByRole("status").filter({ hasText: "Single list" }).waitFor()
      await press.click()
      await add.waitFor({ state: "detached" })
      const shown = inspector(page)
      await shown.getByRole("heading", { name: "Community", exact: true }).waitFor()
      const row = listRow(page, "Community")
      await row.getByText("1.5k", { exact: true }).waitFor()
      assert.match((await shown.innerText()).replace(/\s+/g, " "), /Matches Domains 1\.5k IPv4 \/ CIDR 40 Skipped 2k/, "most of it skipped is said beside it")
      assert.deepEqual(JSON.parse(requests("PUT", "api/rule-sources").at(-1).body), { name: "Community", url: "https://lists.example/a", refreshEverySeconds: 43_200, paused: false, initial: { kind: "single" } })
      const { id } = (await fetch(`${daemon.url}api/state`).then((r) => r.json())).ruleSources.find((x) => x.name === "Community")
      assert.equal(await row.getByText("lists.example/a").count(), 0, "its address is the inspector's to say")
      daemon.fetchedSource(id, { failureCode: "timeout" })
      await row.getByText("Refresh failing: Timeout", { exact: true }).waitFor()
      await shown.getByText("Refresh failing: Timeout", { exact: true }).waitFor()
      assert.equal(await toneOf(nav(page).getByText("Refresh failing", { exact: true })), "warn", "the list's entry says it")
      await page.setViewportSize({ width: 390, height: 844 })
      assert.equal(await page.getByRole("button", { name: "Menu", exact: true }).locator(".bg-warning").count(), 1, "and the Menu button's dot says it in its tone")
    } finally {
      await close()
    }
  })

  test("on a phone a list's row pushes the inspector, whose Refresh spins until the daemon has checked since, Retry now asks again, and its back bar returns to the list", async () => {
    seedLists(COMMUNITY)
    const { page, close } = await open("rule-lists", { width: 390 })
    try {
      assert.equal(await inspector(page).isVisible(), false, "nothing pushed yet")
      await listRow(page, "Community").getByRole("link").first().click()
      await page.waitForURL(/inspect=community/)
      await until(async () => !(await library(page).isVisible()), "the list is under the inspector")
      const back = inspector(page).getByRole("button", { name: "Rule lists" })
      await until(() => back.evaluate((el) => el === document.activeElement), "the back bar takes the keys")
      const refresh = inspector(page).getByRole("button", { name: "Refresh", exact: true })
      await refresh.click()
      await until(async () => (await refresh.getAttribute("aria-busy")) === "true", "it spins")
      await until(() => requests("POST", "api/rule-sources/community/refresh").some((r) => r.status === 202), "the refresh is asked for")
      daemon.fetchedSource("community", {})
      await until(async () => (await refresh.getAttribute("aria-busy")) === null, "it stops once the daemon has checked")
      daemon.fetchedSource("community", { failureCode: "http_503" })
      await inspector(page).getByText("Refresh failing: HTTP 503", { exact: true }).waitFor()
      await inspector(page).getByRole("button", { name: "Retry now" }).click()
      await until(() => requests("POST", "api/rule-sources/community/refresh").length === 2, "Retry now asks again")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, "nothing runs past a phone's screen")
      await back.click()
      await library(page).waitFor()
      assert.equal(new URL(page.url()).search, "", "Back off the inspector")
      await until(() => listRow(page, "Community").getByRole("link").first().evaluate((el) => el === document.activeElement), "the row it was pushed from takes the keys")
    } finally {
      await close()
    }
  })

  test("a pasted list's entries show in the inspector, which names the routes and clients using it, and its Edit dialog's Save over another tab's is refused until it has been told of it", async () => {
    seedSplit([ruleView("r1", "us", GROUP)])
    const { page, close } = await open("rule-lists")
    try {
      await listRow(page, "US streaming").waitFor()
      assert.equal(await listRow(page, "US streaming").getByText(/Used by/).count(), 0, "what uses a list is the inspector's to say")
      await inspect(page, "US streaming")
      const shown = inspector(page)
      await shown.locator("[data-slot=used-by-route]").getByRole("link", { name: "Home", exact: true }).waitFor()
      assert.match(await shownWords(shown.locator("[data-slot=used-by-route]")), /Home · rule 1 of 1 → All Aurora Apple TV/)
      await until(async () => (await shown.locator("[data-slot=entries-preview] pre").innerText().catch(() => "")) === "video.example\n1.1.1.1/32", "the list's entries, read-only")
      assert.equal(await shown.getByRole("textbox").count(), 0, "the inspector holds no field")
      await shown.getByRole("button", { name: "Edit", exact: true }).click()
      const edit = dialog(page, "Edit entries")
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) === "video.example\n1.1.1.1/32\n", "the list's text")
      const press = edit.getByRole("button", { name: "Save list", exact: true })
      assert.equal(await press.isDisabled(), true, "nothing to save")
      await text.fill("video.example\nmusic.example\n")
      await edit.getByText("Saving interrupts Apple TV", { exact: true }).waitFor()
      await edit.getByText("2 entries", { exact: true }).waitFor()
      daemon.changeRuleList("us", { name: "America", text: "theirs.example\n" })
      await edit.getByText("America", { exact: true }).waitFor()
      assert.equal(await text.inputValue(), "video.example\nmusic.example\n", "and keeps what was typed")
      await press.click()
      await toast(page, "changed elsewhere").waitFor()
      assert.equal(daemon.ruleList("us").text, "theirs.example\n", "nothing was overwritten unseen")
      await press.click()
      await edit.waitFor({ state: "detached" })
      const stored = daemon.ruleList("us")
      assert.deepEqual([stored.name, stored.text], ["America", "video.example\nmusic.example\n"])
      const replaced = requests("PUT", "api/rule-lists/us").map((r) => [r.ifMatch, r.status])
      assert.deepEqual(replaced, [['"1"', 412], ['"2"', 200]])
    } finally {
      await close()
    }
  })

  test("a rename of a pasted list saves at once and sends no text, and a single URL's list's Settings edit its source, its URL plain where the view hides none of it, a schedule alone saying nothing of interrupting", async () => {
    seedSplit([ruleView("r1", "us", GROUP)])
    daemon.set(seedRules(US, COMMUNITY, ADS))
    const { page, close } = await open("rule-lists")
    try {
      await inspect(page, "US streaming")
      const edit = inspector(page)
      await edit.getByRole("button", { name: "Rename US streaming" }).click()
      await edit.getByRole("textbox", { name: "Name of US streaming" }).fill("Streams")
      await page.keyboard.press("Enter")
      await until(() => requests("PUT", "api/rule-lists/us").length === 1, "the rename saves at once")
      assert.deepEqual(JSON.parse(requests("PUT", "api/rule-lists/us")[0].body), { name: "Streams", origin: { kind: "manual", text: null } })
      await edit.getByRole("heading", { name: "Streams", exact: true }).waitFor()
      assert.equal(await page.getByText("Renaming doesn't interrupt connections").count(), 0, "nothing said of interrupting")
      await inspect(page, "Community")
      await edit.locator("[data-slot=freshness]").getByText(/^Updated .+ · every 6h$/).waitFor()
      await edit.getByRole("button", { name: "Settings", exact: true }).click()
      const settings = dialog(page, "Settings")
      assert.equal(await settings.getByRole("textbox", { name: "URL" }).inputValue(), "https://lists.example/community", "shown as it is, with nothing hidden")
      assert.equal(await settings.getByRole("button", { name: "Show URL" }).count(), 0, "and no eye")
      assert.equal(requests("GET", "api/rule-sources/community/url").length, 0)
      await settings.getByRole("radio", { name: "Off" }).click()
      assert.equal(await settings.getByText(/interrupt/).count(), 0, "a schedule alone says nothing of interrupting")
      await settings.getByRole("button", { name: "Save list", exact: true }).click()
      await settings.waitFor({ state: "detached" })
      await until(() => requests("PUT", "api/rule-sources/community").length === 1, "the source is saved")
      assert.deepEqual(JSON.parse(requests("PUT", "api/rule-sources/community")[0].body), { name: "Community", url: null, refreshEverySeconds: 21_600, paused: true })
      await edit.locator("[data-slot=freshness]").getByText(/^Auto-refresh off · Updated /).waitFor()
    } finally {
      await close()
    }
  })

  test("a list a split route matches on is deleted once its rule is removed there, and the split route keeps its others", async () => {
    seedSplit([ruleView("r1", "us", GROUP), ruleView("r2", "ads", { kind: "block" })])
    const { page, close } = await open("rule-lists")
    try {
      await inspect(page, "US streaming")
      await inspector(page).getByRole("button", { name: "Delete US streaming", exact: true }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete US streaming?" })
      const remove = doomed.getByRole("button", { name: "Delete", exact: true })
      assert.equal(await remove.isDisabled(), true)
      await doomed.getByText(/^Used by 1 rule\. Remove it to enable Delete; removing a rule saves immediately( and interrupts .+)?\.$/).waitFor()
      assert.equal(await shownWords(doomed.getByRole("listitem")), "Home · rule 1 → All Aurora Remove rule")
      await doomed.getByRole("button", { name: "Remove rule" }).click()
      await until(() => remove.isEnabled(), "Delete enables in place")
      assert.deepEqual(srSent().rules, [{ id: "r2", list: "ads", exit: { kind: "block" } }])
      await remove.click()
      await doomed.waitFor({ state: "detached" })
      assert.equal(daemon.ruleList("us"), undefined)
      assert.equal(await listRow(page, "US streaming").count(), 0)
    } finally {
      await close()
    }
  })

  test("removing a rule over a split route another tab changed says what is stored, and Keep mine removes that rule alone", async () => {
    seedSplit([ruleView("r1", "us", GROUP), ruleView("r2", "ads", { kind: "block" })])
    const { page, close } = await open("rule-lists")
    try {
      await inspect(page, "US streaming")
      await inspector(page).getByRole("button", { name: "Delete US streaming", exact: true }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete US streaming?" })
      await doomed.getByRole("button", { name: "Remove rule" }).waitFor()
      const theirs = [{ id: "r1", list: "us", exit: { kind: "block" } }, { id: "r2", list: "ads", exit: { kind: "direct" } }]
      daemon.changeSplitRoute("sr-tv", { name: "Living Room", rules: theirs }, { announce: false })
      await doomed.getByRole("button", { name: "Remove rule" }).click()
      await toast(page, "changed to US streaming → Block").getByRole("button", { name: "Keep mine" }).click()
      await until(() => srPuts().some((r) => r.status === 200), "Keep mine is taken")
      assert.deepEqual(srSent(), { name: "Living Room", default: { kind: "direct" }, rules: [{ id: "r2", list: "ads", exit: { kind: "direct" } }] })
    } finally {
      await close()
    }
  })
})

describe("split routes", () => {
  test("create from the sidebar's Add → Split route, assign on a slot via ExitMenu, share on another slot, and open Row 3 for live breakdown", async () => {
    seedLists(US, COMMUNITY, ADS)
    const tv = { ...slotView("tv", 1, { name: "Apple TV", exit: { kind: "direct" } }), createdAt: new Date(Date.now() + 60_000).toISOString() }
    daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["tv", tv]]) })
    const { page, close } = await open("")
    try {
      await tile(page, "Apple TV").getByRole("combobox", { name: "Exit of Apple TV" }).click()
      await opened(page).getByRole("option", { name: /^Direct/ }).waitFor()
      assert.equal(await opened(page).getByText("New split route…").count(), 0, "the Exit menu only picks: no New split route… footer")
      assert.equal(await opened(page).locator("[data-slot=menu-footer]").innerText().then((t) => t.replace(/\s+/g, " ").trim()), "Switch for Always 1h 4h 24h", "its one footer is how long a pick holds")
      await page.keyboard.press("Escape")
      await nav(page).getByRole("button", { name: "Add" }).click()
      await page.getByRole("menuitem", { name: "Split route" }).click()
      await page.waitForURL(/\/split-route\/new$/)
      await main(page).getByText("Everything else", { exact: true }).waitFor()
      assert.equal(await main(page).locator(".text-warning").count(), 0, "an untouched new split route says nothing in amber")
      const nameField = main(page).getByRole("textbox", { name: "Name of New split route" })
      await nameField.fill("Home")
      await nameField.press("Enter")
      const picker = ruleAt(page, 1).getByRole("combobox", { name: "Rule list of rule 1" })
      assert.equal(await picker.getAttribute("aria-invalid"), null, "untouched incomplete picker stays neutral, reserving red for failures")
      assert.equal(await createBtn(page).isDisabled(), true)
      await pickList(page, 1, "US streaming")
      await pickExit(page, 1, "All Aurora")
      /* Add rule opens the new rule's list picker. */
      await main(page).getByRole("button", { name: "Add rule" }).click()
      const taken = opened(page).getByRole("option").filter({ hasText: "US streaming" })
      assert.equal(await taken.getAttribute("aria-disabled"), "true")
      assert.match(await taken.innerText(), /Used/)
      const order = await opened(page).getByRole("option").evaluateAll((els) => els.map((el) => el.getAttribute("aria-disabled") === "true" && /Used/.test(el.textContent)))
      assert.deepEqual(order, [...order.filter((u) => !u), ...order.filter((u) => u)], "lists another rule holds come after those that can be picked")
      await opened(page).getByRole("option").filter({ hasText: "Ads" }).click()
      assert.equal(await createBtn(page).isDisabled(), true, "incomplete rule 2 holds Create back")
      await pickExit(page, 2, "Block")
      /* The grip keys a rule: Space picks it up, ↑ carries it, Space drops it, and the focus stays on its grip. */
      await ruleAt(page, 2).getByRole("button", { name: "Reorder rule 2, Ads" }).focus()
      await press(page, "Space")
      await press(page, "ArrowUp")
      await press(page, "Space")
      const grip = ruleAt(page, 1).getByRole("button", { name: "Reorder rule 1, Ads" })
      await until(() => grip.evaluate((el) => el === document.activeElement), "the moved rule's grip keeps the focus")
      await createBtn(page).click()
      await page.waitForURL(/\/split-routes\//)
      const createdId = new URL(page.url()).pathname.split("/").at(-1)
      assert.deepEqual(srSent(-1, createdId), { name: "Home", default: { kind: "direct" }, rules: [{ list: "ads", exit: { kind: "block" } }, { list: "us", exit: GROUP }] })
      await nav(page).getByRole("link", { name: /^Home/ }).waitFor()

      await nav(page).getByRole("link", { name: "Dashboard", exact: true }).click()
      await tile(page, "Apple TV").getByRole("combobox", { name: "Exit of Apple TV" }).click()
      await opened(page).getByRole("option").filter({ hasText: "Home" }).click()
      await until(() => daemon.slot("tv").exit.kind === "split", "Apple TV points at Home")
      assert.deepEqual(slotSent(-1, "tv"), { kind: "setExit", exit: { kind: "split", split: createdId }, duration: "always" })
      assert.equal(await shownWords(tile(page, "Apple TV").getByRole("combobox", { name: "Exit of Apple TV" })), "Home")
      await dot(tile(page, "Apple TV"), "Serving (1 rule)").waitFor()
      await splitLine(page).click()
      await until(async () => JSON.stringify(await routeRows(page).catch(() => [])) === JSON.stringify(["1AdsBlock", "2US streamingAll Aurora15 ms", "Everything elseDirect"]), "Row 3 opens the routes, each with what it does now")
      await page.keyboard.press("Escape")
      await routes(page).waitFor({ state: "detached" })

      // Share the same split route on EU too
      await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).click()
      await opened(page).getByRole("option").filter({ hasText: "Home" }).click()
      await until(() => daemon.slot("eu").exit.kind === "split", "EU shares Home")
      await splitLine(page).click()
      await page.getByRole("link", { name: "Edit split route" }).click()
      await page.waitForURL(new RegExp(`/split-routes/${createdId}$`))
      await main(page).getByRole("heading", { name: "Home" }).waitFor()
      await main(page).locator("[data-slot=used-by]").getByRole("link", { name: /EU/ }).waitFor()
      await main(page).locator("[data-slot=used-by]").getByRole("link", { name: /Apple TV/ }).waitFor()
    } finally {
      await close()
    }
  })

  test("editing an existing split route saves in place, keeps rule ids across Saves, and forbids nesting split routes inside rules", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      assert.equal(await save(page).count(), 0, "footer hidden while clean")
      await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).click()
      assert.equal(await opened(page).getByText("Split routes", { exact: true }).count(), 0, "split routes cannot be nested")
      await opened(page).getByRole("option", { name: "Direct", exact: true }).click()
      await main(page).getByText("Saving interrupts Apple TV", { exact: true }).waitFor()
      await save(page).click()
      await save(page).waitFor({ state: "detached" })
      assert.deepEqual(srSent().rules, [{ id: "r1", list: "ads", exit: { kind: "direct" } }])
      await main(page).getByRole("button", { name: "Add rule" }).click()
      await opened(page).getByRole("option").filter({ hasText: "US streaming" }).click()
      await pickExit(page, 2, "All Aurora")
      await save(page).click()
      await save(page).waitFor({ state: "detached" })
      const addedId = daemon.splitRoute("sr-tv").rules[1].id
      await pickExit(page, 2, "Block")
      await save(page).click()
      await save(page).waitFor({ state: "detached" })
      assert.equal(srSent().rules[1].id, addedId, "second Save keeps the daemon-assigned rule id")
      assert.deepEqual(srPuts().map((r) => [r.ifMatch, r.status]), [['"1"', 200], ['"2"', 200], ['"3"', 200]])
    } finally {
      await close()
    }
  })

  test("unsaved edits ask before leaving, Discard puts them back, and putting an edit back by hand leaves nothing to save", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await pickExit(page, 1, "Direct")
      await save(page).waitFor()
      await pickExit(page, 1, "Block")
      await save(page).waitFor({ state: "detached" })
      await pickExit(page, 1, "Direct")
      await nav(page).getByRole("link", { name: "Dashboard", exact: true }).click()
      await discards(page).getByRole("button", { name: "Keep editing" }).click()
      await discards(page).waitFor({ state: "detached" })
      assert.equal(new URL(page.url()).pathname, `${BASE}split-routes/sr-tv`)
      const exit = ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" })
      await until(() => exit.evaluate((el) => el === document.activeElement), "Keep editing goes back to the Exit last picked, not Save")
      await main(page).getByRole("button", { name: "Discard", exact: true }).click()
      await save(page).waitFor({ state: "detached" })
      assert.equal(await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).innerText(), "Block")
      await pickExit(page, 1, "Direct")
      await nav(page).getByRole("link", { name: "Dashboard", exact: true }).click()
      await discards(page).getByRole("button", { name: "Discard", exact: true }).click()
      await board(page).waitFor()
      assert.equal(srPuts().length, 0)
      const heading = page.getByRole("heading", { name: "Dashboard", level: 1 })
      await until(() => heading.evaluate((el) => el === document.activeElement), "the page left for has its heading focused, not the body")
    } finally {
      await close()
    }
  })

  test("Discard of an Add rule puts the rules back in place and leaves the focus on Add rule, not the body", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      const add = main(page).getByRole("button", { name: "Add rule", exact: true })
      await add.click()
      await ruleAt(page, 2).waitFor()
      await main(page).getByRole("button", { name: "Discard", exact: true }).click()
      await save(page).waitFor({ state: "detached" })
      assert.equal(await ruleAt(page, 2).count(), 0, "the added rule is gone")
      assert.equal(new URL(page.url()).pathname, `${BASE}split-routes/sr-tv`, "Discard stays on the split route")
      assert.notEqual(await page.evaluate(() => document.activeElement?.tagName), "BODY", "the focus is not dropped to the body")
      assert.equal(await add.evaluate((el) => el === document.activeElement), true, "Add rule has the focus")
    } finally {
      await close()
    }
  })

  test("a control that goes while the editor is held never hands the focus to the tester's search, and Add rule takes it once the hold ends", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv", { width: 1280, clock: true })
    try {
      await pickExit(page, 1, "Direct")
      await page.evaluate(() => {
        window.testerFocused = false
        document.addEventListener("focusin", (e) => { if (e.target instanceof Element && e.target.closest("[data-slot=match-tester]")) window.testerFocused = true })
      })
      let release
      let failing = true
      let held = 0
      const out = new Promise((done) => { release = done })
      await page.route("**/api/split-routes/sr-tv", async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        if (failing) return r.fulfill({ status: 503, contentType: "text/plain", body: "busy" })
        held++
        await out
        await r.continue()
      })
      await save(page).focus()
      await page.keyboard.press("Enter")
      const retry = main(page).getByRole("button", { name: "Retry", exact: true })
      for (let i = 0; i < 34; i++) {
        await page.clock.runFor(500)
        await page.waitForTimeout(10)
      }
      await retry.waitFor()
      failing = false
      await retry.focus()
      await page.keyboard.press("Enter")
      await until(() => held === 1, "Retry sends again")
      await page.waitForTimeout(200)
      release()
      await save(page).waitFor({ state: "detached" })
      const add = main(page).getByRole("button", { name: "Add rule", exact: true })
      await until(() => add.evaluate((el) => el === document.activeElement), "Add rule takes the focus once the hold ends")
      assert.equal(await page.evaluate(() => window.testerFocused), false, "the tester's search never took the focus")
    } finally {
      await close()
    }
  })

  test("a new split route's leave called off goes back to the control last in, never Create, and Discard focuses the page it goes to", async () => {
    seedSplit()
    const { page, close } = await open("rule-lists")
    try {
      await library(page).waitFor()
      await page.goto(`${daemon.url}split-route/new`)
      await pickList(page, 1, "US streaming")
      await pickExit(page, 1, "Block")
      assert.equal(await createBtn(page).isEnabled(), true)
      const asks = page.getByRole("alertdialog", { name: /^Discard changes( to .+)?\?$/ })
      await nav(page).getByRole("link", { name: /^Rule lists/ }).click()
      await asks.getByRole("button", { name: "Keep editing" }).click()
      await asks.waitFor({ state: "detached" })
      const exit = ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" })
      await until(() => exit.evaluate((el) => el === document.activeElement), "Keep editing goes back to the Exit last picked")
      await nav(page).getByRole("link", { name: /^Rule lists/ }).click()
      await asks.getByRole("button", { name: "Discard", exact: true }).click()
      const heading = page.getByRole("heading", { name: "Rule lists", level: 1 })
      await until(() => heading.evaluate((el) => el === document.activeElement), "Rule lists has its heading focused, not the body")
    } finally {
      await close()
    }
  })

  test("on a phone a rename keeps the heading's buttons on its row, and Used by's slot is underlined at rest", async () => {
    seedSplit()
    const { page, close } = await open("split-routes/sr-tv", { width: 360, height: 800 })
    try {
      const heading = main(page).locator("[data-slot=split-route-heading]")
      const tops = () => Promise.all(["Delete Home"].map((name) => heading.getByRole("button", { name }).evaluate((el) => Math.round(el.getBoundingClientRect().top))))
      const [rest] = await tops()
      await heading.getByRole("button", { name: "Rename Home" }).click()
      const field = heading.getByRole("textbox", { name: "Name of Home" })
      await field.waitFor()
      assert.deepEqual(await tops(), [rest], "Delete stays where it was")
      const fieldTop = await field.evaluate((el) => el.getBoundingClientRect().top)
      assert.ok(fieldTop < rest + 40, "on the field's row")
      await page.keyboard.press("Escape")
      const slot = main(page).locator("[data-slot=used-by]").getByRole("link", { name: /Apple TV/ })
      assert.equal(await slot.evaluate((el) => getComputedStyle(el.querySelector("span:last-child")).textDecorationLine), "underline")
    } finally {
      await close()
    }
  })

  test("on a 360px phone a rule's server and its group's server stand on the Exit's line, as tall as the Exit, nothing scrolling sideways", async () => {
    seedSplit([ruleView("r1", "us", { kind: "server", server: "l-fra" }), ruleView("r2", "ads", GROUP)])
    const { page, close } = await open("split-routes/sr-tv", { width: 360, height: 800 })
    try {
      for (const n of [1, 2]) {
        const exit = ruleAt(page, n).getByRole("combobox", { name: `Exit of rule ${n}` })
        await exit.waitFor()
        /* The segment is the Exit's neighbour in its row. */
        const [e, segment] = await exit.evaluate((el) => [el.getBoundingClientRect().toJSON(), el.nextElementSibling?.getBoundingClientRect().toJSON() ?? null])
        assert.ok(segment, `rule ${n}: a segment beside its Exit`)
        assert.equal(Math.round(segment.top), Math.round(e.top), `rule ${n}: on the Exit's line`)
        assert.equal(Math.round(segment.height), Math.round(e.height), `rule ${n}: as tall as the Exit`)
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360, "nothing scrolls sideways")
    } finally {
      await close()
    }
  })

  test("a rule's second line says what its list holds and how it matches, or its trouble in its tone: a failing source by why, a list that never loaded as unavailable", async () => {
    seedSplit([ruleView("r1", "community", { kind: "block" }), ruleView("r2", "us", { kind: "direct" })])
    daemon.fetchedSource("community", { failureCode: "timeout" })
    const { page, close } = await open("split-routes/sr-tv", { width: 1280 })
    try {
      await nav(page).getByText("Refresh failing", { exact: true }).waitFor()
      const failing = ruleAt(page, 1).locator("[data-slot=rule-trouble]")
      await failing.waitFor()
      assert.equal(await failing.innerText(), "Refresh failing: Timeout")
      assert.equal(await failing.getAttribute("data-tone"), "warn")
      assert.equal(await shownWords(ruleAt(page, 2).locator("[data-slot=rule-line]")), "2 entries · Domains: TCP · IPv4: TCP & UDP", "a healthy list's entries and how they match")
      assert.equal(await main(page).getByRole("button", { name: /^Edit / }).count(), 0, "no Edit pencil: the row itself opens the list")
      daemon.set(seedRules(US, NEVER_LOADED, ADS))
      await page.reload()
      await until(async () => (await failing.innerText().catch(() => "")) === "List unavailable", "a list that never loaded matches nothing")
      assert.equal(await failing.getAttribute("data-tone"), "bad")
      const [healthy, troubled] = await Promise.all([2, 1].map((n) => ruleAt(page, n).evaluate((el) => el.clientHeight)))
      assert.equal(troubled, healthy, "a troubled rule is as tall as a healthy one, its trouble on the second line")
    } finally {
      await close()
    }
  })

  test("at 1440 with the inspector docked a mixed rule's hint fits unclipped, and a blank new split route hides the match tester until a list is picked", async () => {
    seedSplit([ruleView("r1", "us", GROUP)])
    const { page, close } = await open("split-routes/sr-tv", { width: 1440 })
    try {
      const hint = ruleAt(page, 1).locator("[data-slot=rule-line] span").last()
      await hint.waitFor()
      assert.equal(await hint.innerText(), "2 entries · Domains: TCP · IPv4: TCP & UDP")
      assert.equal(await hint.evaluate((el) => el.scrollWidth <= el.clientWidth), true, "mixed rule hint fits without clipping at 1440")
    } finally {
      await close()
    }
    const blank = await open("split-route/new", { width: 1440 })
    try {
      await createBtn(blank.page).waitFor()
      assert.equal(await main(blank.page).locator("[data-slot=match-tester]").count(), 0, "hidden before any rule picks a list")
      await pickList(blank.page, 1, "US streaming")
      await main(blank.page).locator("[data-slot=match-tester]").waitFor()
    } finally {
      await blank.close()
    }
  })

  test("a press on a rule's free ground shows its list in the inspector, the row marked, and the inspector's trouble block fixes it in one press", async () => {
    seedSplit([ruleView("r1", "us", GROUP), ruleView("r2", "p-gone", { kind: "block" })])
    const source = ruleSource("roscom", "RoscomVPN", { url: "https://lists.example/roscomvpn.json", holds: { kind: "profile", profileName: "RoscomVPN", order: ["block", "proxy", "direct"], defaultExit: "proxy" } })
    daemon.set(seedRules(US, ADS, { source, lists: [pickedList("p-gone", "RoscomVPN · Proxy IPs", "roscom", { kind: "bucket", bucket: "ProxyIp" }, { entries: 0, ipCount: 12, state: { removedUpstream: true } })] }))
    const { page, close } = await open("split-routes/sr-tv", { width: 1440 })
    try {
      const insp = inspector(page)
      await insp.getByRole("heading", { name: "RoscomVPN · Proxy IPs" }).waitFor()
      assert.equal(await ruleAt(page, 2).getAttribute("data-selected"), "docked", "a troubled rule is shown by default")
      await insp.getByText("Removed upstream", { exact: true }).waitFor()
      await ruleAt(page, 1).locator("[data-slot=rule-line]").click()
      await insp.getByRole("heading", { name: "US streaming", exact: true }).waitFor()
      assert.match(page.url(), /inspect=us/)
      assert.equal(await ruleAt(page, 1).getAttribute("data-selected"), "asked")
      await ruleAt(page, 2).locator("[data-slot=rule-line]").click()
      await insp.getByRole("button", { name: "Remove rule" }).click()
      await until(async () => (await main(page).locator("[data-rule]").count()) === 1, "the rule goes from the draft")
      assert.equal(await save(page).isEnabled(), true, "and waits for Save")
    } finally {
      await close()
    }
  })

  test("a rule dragged by its grip moves the rules it passes as it goes and lands where it is dropped, its grip keeping the focus, with no ↑ ↓ beside Remove", async () => {
    seedSplit([ruleView("r1", "us", GROUP), ruleView("r2", "ads", { kind: "block" }), ruleView("r3", "community", { kind: "direct" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      const names = () => Promise.all([1, 2, 3].map((n) => ruleAt(page, n).getByRole("combobox", { name: `Rule list of rule ${n}` }).innerText()))
      await until(async () => (await names()).join() === "US streaming,Ads,Community", "the rules")
      assert.equal(await main(page).getByRole("button", { name: /^Move rule/ }).count(), 0, "no ↑ ↓ on a wide screen")
      assert.equal(await ruleAt(page, 2).getByRole("button", { name: "Remove rule 2, Ads" }).isVisible(), true)
      assert.equal(await ruleAt(page, 2).getByRole("button", { name: "Actions for rule 2, Ads" }).isVisible(), false, "the ⋯ is a phone's")
      const grip = ruleAt(page, 1).getByRole("button", { name: "Reorder rule 1, US streaming" })
      assert.equal(await grip.getAttribute("title"), "Drag to reorder")
      const [g, second, last] = [await grip.boundingBox(), await ruleAt(page, 2).boundingBox(), await ruleAt(page, 3).boundingBox()]
      await page.mouse.move(g.x + g.width / 2, g.y + g.height / 2)
      await page.mouse.down()
      await page.mouse.move(g.x + g.width / 2, last.y + last.height - 4, { steps: 12 })
      await until(async () => (await ruleAt(page, 2).boundingBox()).y < second.y - 10, "the rule passed makes way as the drag goes")
      assert.match(await ruleAt(page, 1).getAttribute("class"), /shadow-md/, "the dragged rule stands above the rest")
      assert.equal(Math.round((await ruleAt(page, 1).boundingBox()).x), Math.round(second.x), "it moves only up and down")
      await page.mouse.up()
      await until(async () => (await names()).join() === "Ads,Community,US streaming", "dropped after the last")
      const moved = ruleAt(page, 3).getByRole("button", { name: "Reorder rule 3, US streaming" })
      await until(() => moved.evaluate((el) => el === document.activeElement), "the moved rule's grip keeps the focus")
      await press(page, "Space")
      await press(page, "ArrowUp")
      await press(page, "ArrowUp")
      await press(page, "Space")
      await until(async () => (await names()).join() === "US streaming,Ads,Community", "carried back to the top by its keys")
      await until(() => ruleAt(page, 1).getByRole("button", { name: "Reorder rule 1, US streaming" }).evaluate((el) => el === document.activeElement), "its grip keeps the focus")
      await press(page, "Space")
      await press(page, "ArrowDown")
      await press(page, "Escape")
      await until(async () => (await names()).join() === "US streaming,Ads,Community", "Escape puts it back")
      await press(page, "Space")
      await press(page, "ArrowDown")
      await press(page, "Enter")
      await until(async () => (await names()).join() === "Ads,US streaming,Community", "Enter drops it too")
      await save(page).click()
      await save(page).waitFor({ state: "detached" })
      assert.deepEqual(srSent().rules.map((r) => r.list), ["ads", "us", "community"])
    } finally {
      await close()
    }
  })

  test("on a 360px phone a rule's ⋯ moves it up and down, its focus back on the ⋯, and removes it", async () => {
    seedSplit([ruleView("r1", "us", GROUP), ruleView("r2", "ads", { kind: "block" }), ruleView("r3", "community", { kind: "direct" })])
    const { page, close } = await open("split-routes/sr-tv", { width: 360, height: 800 })
    try {
      const names = () => Promise.all([1, 2, 3].map((n) => ruleAt(page, n).getByRole("combobox", { name: `Rule list of rule ${n}` }).innerText()))
      await until(async () => (await names()).join() === "US streaming,Ads,Community", "the rules")
      assert.equal(await main(page).getByRole("button", { name: /^Move rule/ }).count(), 0, "no ↑ ↓ on a phone either")
      assert.equal(await ruleAt(page, 2).getByRole("button", { name: "Remove rule 2, Ads" }).isVisible(), false, "Remove is in the ⋯")
      assert.equal(await ruleAt(page, 2).getByRole("button", { name: "Reorder rule 2, Ads" }).isVisible(), true, "the grip stands")
      await ruleAt(page, 1).getByRole("button", { name: "Actions for rule 1, US streaming" }).click()
      assert.deepEqual(await Promise.all(["Move up", "Move down", "Remove"].map((name) => menuItem(page, name).getAttribute("aria-disabled"))), ["true", null, null], "the first rule moves only down")
      await page.keyboard.press("Escape")
      await ruleAt(page, 2).getByRole("button", { name: "Actions for rule 2, Ads" }).click()
      await menuItem(page, "Move up").click()
      await until(async () => (await names()).join() === "Ads,US streaming,Community", "moved up")
      const actions = (n, name) => ruleAt(page, n).getByRole("button", { name: `Actions for rule ${n}, ${name}` })
      await until(() => actions(1, "Ads").evaluate((el) => el === document.activeElement), "the focus back on the moved rule's ⋯")
      await page.keyboard.press("Enter")
      await menuItem(page, "Move down").click()
      await until(async () => (await names()).join() === "US streaming,Ads,Community", "moved down")
      await until(() => actions(2, "Ads").evaluate((el) => el === document.activeElement), "the focus on the ⋯ again")
      await page.keyboard.press("Enter")
      await menuItem(page, "Remove").click()
      await until(async () => (await main(page).getByRole("listitem").count()) === 2, "removed")
      await until(() => actions(2, "Community").evaluate((el) => el === document.activeElement), "the focus on its neighbour's ⋯")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360, "nothing scrolls sideways")
    } finally {
      await close()
    }
  })

  test("a rule's grip stands while it is the only one, and drags nothing, as its ⋯ moves it nowhere", async () => {
    seedSplit([ruleView("r1", "us", GROUP)])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      const grip = ruleAt(page, 1).getByRole("button", { name: "Reorder rule 1, US streaming" })
      await grip.waitFor()
      assert.equal(await grip.isDisabled(), true, "a lone rule's grip drags nothing")
      const before = await grip.boundingBox()
      await main(page).getByRole("button", { name: "Add rule", exact: true }).click()
      await opened(page).waitFor()
      await page.keyboard.press("Escape")
      const first = grip
      await until(async () => !(await first.isDisabled()), "two rules, and the grip drags")
      const after = await first.boundingBox()
      assert.deepEqual([after.x, after.y, after.width], [before.x, before.y, before.width], "the grip never moves as a second rule comes")
      await page.setViewportSize({ width: 360, height: 800 })
      await main(page).locator("[data-rule]").nth(1).getByRole("button", { name: "Actions for rule 2" }).click()
      await menuItem(page, "Remove").click()
      await until(() => first.isDisabled(), "alone again, and still")
      assert.equal(await first.isVisible(), true, "the grip stands on a phone")
      await ruleAt(page, 1).getByRole("button", { name: "Actions for rule 1, US streaming" }).click()
      assert.deepEqual(await Promise.all(["Move up", "Move down"].map((name) => menuItem(page, name).getAttribute("aria-disabled"))), ["true", "true"])
    } finally {
      await close()
    }
  })

  test("Add rule spans the card and adds a rule to pick a list for, a new one too, while no list has entries yet", async () => {
    const { page, close } = await open("split-route/new")
    try {
      const add = main(page).getByRole("button", { name: "Add rule", exact: true })
      const [row, frame] = await Promise.all([add.boundingBox(), main(page).locator("ol[aria-label=Rules], button[data-add-rule]").first().locator("..").boundingBox()])
      assert.equal(Math.round(row.width), Math.round(frame.width) - 2, "the card's width, inside its border")
      await main(page).getByText("Add a rule list first", { exact: true }).waitFor()
      assert.equal(await createBtn(page).isDisabled(), true, "the hint says why Create waits")
      await add.click()
      await opened(page).getByRole("button", { name: "New rule list…" }).waitFor()
      assert.equal(await ruleAt(page, 1).getByRole("combobox", { name: "Rule list of rule 1" }).getAttribute("aria-expanded"), "true", "Add rule opens the new rule's list picker")
    } finally {
      await close()
    }
  })

  test("removing a rule moves focus to its neighbour's Remove and then to Add rule", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" }), ruleView("r2", "us", { kind: "direct" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      const focused = (locator) => until(() => locator.evaluate((el) => el === document.activeElement), "the focus")
      await ruleAt(page, 1).getByRole("button", { name: "Remove rule 1, Ads" }).click()
      await focused(ruleAt(page, 1).getByRole("button", { name: "Remove rule 1, US streaming" }))
      await page.keyboard.press("Enter")
      await focused(main(page).getByRole("button", { name: "Add rule" }))
      await save(page).click()
      await save(page).waitFor({ state: "detached" })
      assert.deepEqual(srSent().rules, [])
    } finally {
      await close()
    }
  })

  test("on a phone the last rule's ⋯ Remove moves focus to Add rule", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv", { width: 360, height: 800 })
    try {
      await ruleAt(page, 1).getByRole("button", { name: "Actions for rule 1, Ads" }).click()
      await menuItem(page, "Remove").click()
      await until(() => main(page).getByRole("button", { name: "Add rule" }).evaluate((el) => el === document.activeElement), "Add rule has the focus")
    } finally {
      await close()
    }
  })

  test("a Save over another tab's is a conflict that keeps the edits, and the next Save lands over it", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await pickExit(page, 1, "Direct")
      daemon.changeSplitRoute("sr-tv", { name: "Living Room", default: { kind: "block" } }, { announce: false })
      await save(page).click()
      await toast(page, "changed elsewhere").waitFor()
      await main(page).getByRole("heading", { name: "Living Room" }).waitFor()
      await save(page).click()
      await save(page).waitFor({ state: "detached" })
      assert.deepEqual(srSent(), { name: "Living Room", default: { kind: "block" }, rules: [{ id: "r1", list: "ads", exit: { kind: "direct" } }] })
      assert.deepEqual(srPuts().map((r) => [r.ifMatch, r.status]), [['"1"', 412], ['"2"', 200]])
    } finally {
      await close()
    }
  })

  test("a Save over another tab's announced change is a conflict: the edit stays, and the rule the other tab added is never dropped unseen", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await pickExit(page, 1, "Direct")
      const reads = requests("GET", "api/state").length
      daemon.changeSplitRoute("sr-tv", { rules: [{ id: "r1", list: "ads", exit: { kind: "block" } }, { id: "r2", list: "us", exit: GROUP }] })
      await until(() => requests("GET", "api/state").length > reads, "the page reads what the other tab saved")
      await readsAnswered(page, "api/state")
      await save(page).click()
      const said = toast(page, "changed elsewhere")
      await said.waitFor()
      assert.deepEqual(srPuts().map((r) => [r.ifMatch, r.status]), [['"1"', 412]], "the Save names the revision the edit began over")
      assert.deepEqual(daemon.splitRoute("sr-tv").rules.map((r) => r.id), ["r1", "r2"], "the other tab's rule stands")
      assert.match((await said.innerText()).replace(/\s+/g, " "), /2 rules/, "the toast says what is stored")
      assert.equal(await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).innerText(), "Direct", "the edit stays")
    } finally {
      await close()
    }
  })

  test("a rename while the rules are edited saves at once and keeps the edits: Save then meets no conflict of its own rename, and Discard puts back only the rules", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      const exit = ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" })
      const rename = async (from, to) => {
        await main(page).getByRole("button", { name: `Rename ${from}` }).click()
        const field = main(page).getByRole("textbox", { name: `Name of ${from}` })
        await field.fill(to)
        await field.press("Enter")
        await until(() => daemon.splitRoute("sr-tv").name === to, `the rename to ${to} saves at once`)
        await main(page).getByRole("button", { name: `Rename ${to}` }).waitFor()
      }
      await pickExit(page, 1, "Direct")
      await save(page).waitFor()
      await rename("Home", "Den")
      assert.deepEqual(daemon.splitRoute("sr-tv").rules.map((r) => r.exit), [{ kind: "block" }], "the rename carries none of the rule's edit")
      assert.equal(await exit.innerText(), "Direct", "the edit stays")
      await until(() => save(page).isEnabled(), "still to save")
      await save(page).click()
      await save(page).waitFor({ state: "detached" })
      await until(() => daemon.splitRoute("sr-tv").rules[0]?.exit.kind === "direct", "Save sends the edit")
      assert.deepEqual(srPuts().map((r) => [r.ifMatch, r.status]), [['"1"', 200], ['"2"', 200]], "over the renamed revision: no 412")
      assert.equal(daemon.splitRoute("sr-tv").name, "Den", "and keeps the name")
      assert.equal(await toast(page, "changed").count(), 0, "no conflict")

      await pickExit(page, 1, "Block")
      await save(page).waitFor()
      await rename("Den", "Study")
      assert.equal(await exit.innerText(), "Block", "the edit stays")
      await main(page).getByRole("button", { name: "Discard", exact: true }).click()
      await save(page).waitFor({ state: "detached" })
      assert.equal(await exit.innerText(), "Direct", "Discard puts the rule back")
      assert.equal(await main(page).getByRole("button", { name: "Rename Study" }).count(), 1, "and leaves the saved name")
      assert.equal(daemon.splitRoute("sr-tv").name, "Study")
    } finally {
      await close()
    }
  })

  test("after a rename lands under edited rules, another tab's change before Save is still a conflict", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await pickExit(page, 1, "Direct")
      await save(page).waitFor()
      await main(page).getByRole("button", { name: "Rename Home" }).click()
      const field = main(page).getByRole("textbox", { name: "Name of Home" })
      await field.fill("Den")
      await field.press("Enter")
      await until(() => daemon.splitRoute("sr-tv").name === "Den", "the rename lands")
      await until(() => save(page).isEnabled(), "and settles, the edit still to save")
      const reads = requests("GET", "api/state").length
      daemon.changeSplitRoute("sr-tv", { rules: [{ id: "r1", list: "ads", exit: GROUP }] })
      await until(() => requests("GET", "api/state").length > reads, "the page reads what the other tab saved")
      await readsAnswered(page, "api/state")
      await save(page).click()
      await toast(page, "changed elsewhere").waitFor()
      assert.deepEqual(srPuts().map((r) => r.status), [200, 412], "the rename lands; the Save over the other tab's change is refused")
      assert.deepEqual(daemon.splitRoute("sr-tv").rules.map((r) => r.exit), [GROUP], "the other tab's change stands")
    } finally {
      await close()
    }
  })

  test("a rename over another tab's rename made while the field was open is a conflict naming both, and Keep mine renames over it", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await main(page).getByRole("button", { name: "Rename Home" }).click()
      daemon.changeSplitRoute("sr-tv", { name: "Living Room" })
      const field = main(page).getByRole("textbox", { name: "Name of Living Room" })
      await field.waitFor()
      await field.fill("Den")
      await field.press("Enter")
      const said = toast(page, "changed to")
      await said.waitFor()
      assert.match((await said.innerText()).replace(/\s+/g, " "), /changed to Living Room Your value: Den/)
      assert.deepEqual(srPuts().map((r) => [r.ifMatch, r.status]), [['"1"', 412]])
      assert.equal(daemon.splitRoute("sr-tv").name, "Living Room", "the other tab's name stands until Keep mine")
      await said.getByRole("button", { name: "Keep mine" }).click()
      await until(() => daemon.splitRoute("sr-tv").name === "Den", "Keep mine renames over what is stored")
    } finally {
      await close()
    }
  })

  test("a rename over another tab's change to the rules alone lands over it", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await main(page).getByRole("button", { name: "Rename Home" }).click()
      const reads = requests("GET", "api/state").length
      daemon.changeSplitRoute("sr-tv", { default: { kind: "block" } })
      await until(() => requests("GET", "api/state").length > reads, "the page reads what the other tab saved")
      await readsAnswered(page, "api/state")
      const field = main(page).getByRole("textbox", { name: "Name of Home" })
      await field.fill("Den")
      await field.press("Enter")
      await until(() => daemon.splitRoute("sr-tv").name === "Den", "the rename lands")
      assert.deepEqual(srPuts().map((r) => [r.ifMatch, r.status]), [['"2"', 200]])
      assert.deepEqual(daemon.splitRoute("sr-tv").default, { kind: "block" }, "and keeps the other tab's change")
    } finally {
      await close()
    }
  })

  test("a new split route's name as typed, before Enter, is what Create, leaving and Back go by", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("")
    try {
      await nav(page).getByRole("button", { name: "Add" }).click()
      await page.getByRole("menuitem", { name: "Split route" }).click()
      await page.waitForURL(/\/split-route\/new$/)
      await pickList(page, 1, "US streaming")
      await pickExit(page, 1, "Block")
      assert.equal(await createBtn(page).isEnabled(), true, "the free name can be created")
      await main(page).getByRole("button", { name: "Rename New split route" }).click()
      const field = main(page).getByRole("textbox", { name: "Name of New split route" })
      await field.fill("home")
      await main(page).getByText("Name in use", { exact: true }).waitFor()
      assert.equal(await createBtn(page).isDisabled(), true, "a name in use, as typed, holds Create back")
      await field.fill(" ")
      assert.equal(await createBtn(page).isDisabled(), true, "and so does a blank one")
      await field.fill("Den")
      await page.goBack()
      const asks = page.getByRole("alertdialog", { name: /^Discard changes( to .+)?\?$/ })
      await asks.waitFor()
      await asks.getByRole("button", { name: "Keep editing" }).click()
      await asks.waitFor({ state: "detached" })
      assert.equal(new URL(page.url()).pathname, `${BASE}split-route/new`, "Back asks before it drops a typed name")
      await createBtn(page).click()
      await page.waitForURL(/\/split-routes\//)
      const createdId = new URL(page.url()).pathname.split("/").at(-1)
      assert.equal(srSent(-1, createdId).name, "Den", "Create sends the name typed")
    } finally {
      await close()
    }
  })

  test("a split route stored at id new opens at its own address, apart from a new split route's", async () => {
    seedLists(US, COMMUNITY, ADS)
    daemon.set({ splitRoutes: new Map([["new", splitRouteView("new", 1, { name: "Stored new", default: { kind: "direct" }, rules: [{ id: "r1", list: "ads", exit: { kind: "block" } }] }, [])]]) })
    const { page, close } = await open("split-routes/new")
    try {
      await main(page).getByRole("heading", { name: "Stored new" }).waitFor()
      assert.equal(await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).innerText(), "Block")
      await page.goto(`${daemon.url}split-route/new`)
      await main(page).getByRole("textbox", { name: "Name of New split route" }).waitFor()
      await page.goto(`${daemon.url}split-routes/nothing`)
      await main(page).getByText(/not found/i).first().waitFor()
    } finally {
      await close()
    }
  })

  test("deleting a split route lists every slot using it, repoints them inline, deletes it once unused, and leaves its page for the Dashboard", async () => {
    seedSplit([ruleView("r1", "us", GROUP)])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await main(page).getByRole("button", { name: "Delete Home" }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete Home?" })
      const remove = doomed.getByRole("button", { name: "Delete", exact: true })
      assert.equal(await remove.isDisabled(), true)
      const exit = doomed.getByRole("combobox", { name: "Exit of Apple TV" })
      assert.equal(await shownWords(exit), "Select new exit")
      await exit.click()
      assert.equal(await opened(page).locator('[data-value="split:sr-tv"]').count(), 0, "doomed split route omitted")
      await opened(page).getByRole("option", { name: "Direct", exact: true }).click()
      await until(() => remove.isEnabled(), "Delete enables")
      await remove.click()
      await until(() => daemon.splitRoute("sr-tv") === undefined, "split route deleted")
      await board(page).waitFor()
      assert.equal(new URL(page.url()).pathname.replace(/\/?$/, "/"), BASE, "its page leaves for the Dashboard")
      assert.equal(await page.getByText(/not found/i).count(), 0, "never Not found")
      await page.goto(`${daemon.url}split-routes/sr-tv`)
      await main(page).getByText(/not found/i).first().waitFor()
      assert.equal(new URL(page.url()).pathname, `${BASE}split-routes/sr-tv`, "its address opened afresh is Not found, and stays")
    } finally {
      await close()
    }
  })

  test("a remote list made from a rule's New rule list… opens in Add rule list's dialog over the route, reads synchronously, refuses bad URLs there, fills the rule, and Save is ready at once", async () => {
    seedSplit([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await main(page).getByRole("button", { name: "Add rule" }).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      await add.waitFor()
      assert.doesNotMatch(page.url(), /inspect=new/, "the address says nothing of it")
      daemon.set({ listFetchAnswer: "timeout" })
      await add.getByRole("textbox", { name: "URL or entries" }).fill("https://lists.example/fresh")
      const urlErr = add.getByText("Couldn't read the URL: Request timed out", { exact: true })
      await urlErr.waitFor()
      const errFit = await urlErr.evaluate((el) => {
        const lh = parseFloat(getComputedStyle(el).lineHeight) || 18
        const r = el.getBoundingClientRect()
        const retry = el.closest("div")?.querySelector("button")?.getBoundingClientRect() ?? null
        return { overflow: el.scrollWidth - el.clientWidth, lines: r.height / lh, sameRow: retry !== null && retry.left >= r.left && Math.abs((retry.top + retry.height / 2) - (r.top + r.height / 2)) <= lh }
      })
      assert.ok(errFit.overflow <= 1 && errFit.lines <= 2.25 && errFit.sameRow, `URL error wraps cleanly to <=2 lines beside Retry: ${JSON.stringify(errFit)}`)
      daemon.set({ listFetchAnswer: null })
      await add.getByRole("textbox", { name: "URL or entries" }).fill("https://lists.example/fresh-ok")
      await add.getByRole("status").filter({ hasText: "Single list" }).waitFor()
      await add.getByRole("textbox", { name: "Name" }).fill("Fresh")
      await add.getByRole("button", { name: "Add", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await inspector(page).getByRole("heading", { name: "Fresh", exact: true }).waitFor()
      await until(async () => (await ruleAt(page, 2).getByRole("combobox", { name: "Rule list of rule 2" }).innerText()) === "Fresh", "the rule has it")
      await pickExit(page, 2, "Block")
      await until(() => save(page).isEnabled(), "Save is immediately enabled after sync fetch")
      await main(page).getByRole("button", { name: "Discard" }).click()
      await toast(page, "Added to Rule lists").waitFor()
      const kept = (await fetch(`${daemon.url}api/state`).then((r) => r.json())).ruleLists.find((l) => l.name === "Fresh")
      assert.ok(kept, "the list stays in Rule lists")
    } finally {
      await close()
    }
  })

  /** A rule's Exit and what its route does now, in one group. */
  const exitGroup = (page, n) => ruleAt(page, n).locator("[data-field=exit][role=group]")
  const segmentOf = (page, n) => exitGroup(page, n).locator("[data-slot=route-segment]")

  test("each rule says what it does now in the segment joined to its Exit: one server's ping, a pool with servers and none up Offline and read-only, a check's spinner, nothing for Block", async () => {
    const down = { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null, applied: { kind: "down", reason: "confirmedDead" } }
    seedSplit([
      ruleView("r1", "us", { kind: "server", server: "l-fra" }, { listPending: true }),
      ruleView("r2", "community", GROUP, down),
      ruleView("r3", "ads", { kind: "block" }, { pending: true, applied: { kind: "down", reason: "unselected" } }),
    ])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await segmentOf(page, 1).getByText("9 / 13 ms").waitFor()
      await ruleAt(page, 1).getByText("Update pending", { exact: true }).waitFor()
      await until(async () => (await shownWords(segmentOf(page, 2))) === "Offline", "a full pool with no server up")
      assert.equal(await toneOf(segmentOf(page, 2)), "bad")
      assert.equal(await segmentOf(page, 2).evaluate((el) => el.matches("a, button") || el.querySelector("a, button") !== null), false, "Offline is read-only")
      assert.equal(await ruleAt(page, 2).getByText("No servers").count(), 0, "No servers is an empty pool's alone")
      await ruleAt(page, 3).getByRole("combobox", { name: "Exit of rule 3" }).locator("[data-slot=spinner]").waitFor()
      assert.equal(await segmentOf(page, 3).count(), 0, "Block has no segment")
      daemon.changeRule("tv", "r2", { ...down, status: "checking", downReason: null })
      await until(async () => (await segmentOf(page, 2).getAttribute("aria-label")) === "Checking servers…", "the pool's check")
      daemon.changeRule("tv", "r3", { pending: false })
      await until(async () => (await ruleAt(page, 3).getByRole("combobox", { name: "Exit of rule 3" }).locator("[data-slot=spinner]").count()) === 0, "applied, the spinner goes")
      await pickExit(page, 3, "Direct")
      assert.equal(await segmentOf(page, 3).count(), 0, "Direct has no segment")
      await pickExit(page, 3, "Amsterdam")
      await until(async () => (await shownWords(segmentOf(page, 3))) === "After save", "an edited rule's segment says it shows once saved")
      await main(page).locator("section[aria-label=Default]").getByRole("combobox").click()
      await opened(page).getByRole("option").filter({ hasText: "Amsterdam" }).first().click()
      await until(async () => (await shownWords(main(page).locator("section[aria-label=Default] [data-slot=route-segment]"))) === "After save", "an edited Everything else also says After save")
    } finally {
      await close()
    }
  })

  test("on a coarse pointer, split-route flush cells keep clean hit areas and opening a rule's list picker on its own list hands an arrow and typed letters off to Search", async () => {
    seedSplit([ruleView("r1", "us", GROUP), ruleView("r2", "ads", { kind: "block" })])
    seedLists(ruleList("us", "US streaming", "video.example\n"), COMMUNITY, ruleList("ads", "Ads", "a.example\nb.example\n"))
    const { page, context, close } = await open("split-routes/sr-tv", { width: 390, height: 844, touch: true })
    try {
      const cdp = await context.newCDPSession(page)
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
      await ruleAt(page, 1).getByText(/^1 entry\b/).waitFor()
      assert.equal(await ruleAt(page, 1).getByText("1 entries").count(), 0, "singular 1 entry")
      const steals = await page.evaluate(() => {
        const targets = [
          ...document.querySelectorAll('ol[aria-label="Rules"] li [data-part="drag"], ol[aria-label="Rules"] li [data-field="list"] button, ol[aria-label="Rules"] li [data-field="exit"] button, ol[aria-label="Rules"] li [data-part="actions"]'),
          document.querySelector("button[data-add-rule]"),
        ].filter((el) => el && el.checkVisibility())
        const bad = []
        for (const el of targets) {
          const r = el.getBoundingClientRect()
          for (const [x, y, side] of [[r.left + 1.5, (r.top + r.bottom) / 2, "L"], [r.right - 1.5, (r.top + r.bottom) / 2, "R"], [(r.left + r.right) / 2, r.top + 1.5, "T"], [(r.left + r.right) / 2, r.bottom - 1.5, "B"]]) {
            const hit = document.elementFromPoint(x, y)
            if (!hit || (!el.contains(hit) && !hit.contains(el))) bad.push({ label: el.getAttribute("aria-label") || el.textContent?.trim(), side, hit: hit?.getAttribute("aria-label") || hit?.tagName })
          }
        }
        return bad
      })
      assert.deepEqual(steals, [], "no flush split-route cell loses its edge hit area to a neighbor on coarse pointer")
      await ruleAt(page, 1).getByRole("combobox", { name: "Rule list of rule 1" }).click()
      await opened(page).waitFor()
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-slot")), "popover-content", "container takes initial focus on coarse pointer")
      const highlighted = () => opened(page).locator("[cmdk-item][data-selected=true]").first().getAttribute("data-value")
      await until(async () => (await highlighted()) === "us", "it opens on the rule's own list")
      /* Ads, after US streaming, is another rule's and can't be picked, so the step that moves is up, to Community. */
      await page.keyboard.press("ArrowUp")
      await until(async () => (await highlighted()) === "community", "ArrowUp hands off and moves the highlight")
      await page.keyboard.press("Escape")
      await opened(page).waitFor({ state: "detached" })
      await ruleAt(page, 1).getByRole("combobox", { name: "Rule list of rule 1" }).click()
      await opened(page).waitFor()
      await page.keyboard.press("a")
      const search = opened(page).getByRole("combobox", { name: "Search rule lists" })
      await until(async () => (await search.inputValue()) === "a", "typing on the container hands off to Search")
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Search rule lists")
    } finally {
      await close()
    }
  })

  test("Save keeps keyboard focus and fixed width while in flight without sending a duplicate PUT, and phone 503 errors render inside the sticky bar in view", async () => {
    seedSplit([ruleView("r1", "us", GROUP), ruleView("r2", "community", { kind: "server", server: "l-ams" }), ruleView("r3", "ads", { kind: "block" })])
    {
      const { page, close } = await open("split-routes/sr-tv", { width: 1280 })
      try {
        await pickExit(page, 3, "Amsterdam")
        const saveBtn = save(page)
        const discardBtn = main(page).getByRole("button", { name: "Discard", exact: true })
        const [saveBefore, discardBefore] = await Promise.all([saveBtn.boundingBox(), discardBtn.boundingBox()])
        let release
        const held = new Promise((done) => { release = done })
        await page.route("**/api/split-routes/sr-tv", async (r) => {
          if (r.request().method() === "PUT") await held
          await r.continue()
        })
        await saveBtn.focus()
        await page.keyboard.press("Enter")
        await until(async () => (await saveBtn.getAttribute("aria-disabled")) === "true", "Save marks aria-disabled while busy")
        assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), "Save", "focus stays on Save during flight")
        const [saveBusy, discardBusy] = await Promise.all([saveBtn.boundingBox(), discardBtn.boundingBox()])
        assert.ok(Math.abs(saveBusy.width - saveBefore.width) <= 1, "Save keeps its width while spinning")
        assert.ok(Math.abs(discardBusy.x - discardBefore.x) <= 1, "Discard stays put while Save spins")
        await page.keyboard.press("Enter")
        await page.waitForTimeout(100)
        release()
        await saveBtn.waitFor({ state: "detached" })
        assert.equal(srPuts().length, 1, "second Enter sends no duplicate PUT")
      } finally {
        await close()
      }
    }
    {
      seedSplit([ruleView("r1", "us", GROUP), ruleView("r2", "community", { kind: "server", server: "l-ams" }), ruleView("r3", "ads", { kind: "block" })])
      const { page, close } = await open("split-routes/sr-tv", { width: 360, height: 640, touch: true, clock: true })
      try {
        await page.route("**/api/split-routes/sr-tv", (r) => (r.request().method() === "PUT" ? r.fulfill({ status: 503, contentType: "text/plain", body: "busy" }) : r.continue()))
        await pickExit(page, 3, "Amsterdam")
        await save(page).click()
        for (let i = 0; i < 34; i++) {
          await page.clock.runFor(500)
          await page.waitForTimeout(10)
        }
        const trouble = main(page).locator(".sticky [data-slot=write-trouble]")
        await trouble.getByText("Server error (HTTP 503)", { exact: true }).waitFor()
        await trouble.getByRole("button", { name: "Retry", exact: true }).waitFor()
        const box = await trouble.boundingBox()
        assert.ok(box && box.y >= 0 && box.y + box.height <= 640, `save error stays inside the 640px phone viewport (got ${box?.y}..${box && box.y + box.height})`)
      } finally {
        await close()
      }
    }
  })

  test("a live pool's segment is the flag and ping of the server it is on, read-only: its card names the server, its ping and its stability", async () => {
    seedSplit([ruleView("r1", "us", GROUP)])
    const { page, close } = await open("split-routes/sr-tv", { width: 1280 })
    try {
      const segment = segmentOf(page, 1)
      await segment.getByText(/^\d+ \/ \d+ ms$/).waitFor()
      assert.equal(await segment.getAttribute("data-segment"), "pool")
      assert.equal(await segment.locator("[data-slot=flag], img, svg").count() > 0, true, "the server's flag")
      assert.equal(await segment.getAttribute("aria-haspopup"), null, "no menu of the pool's servers")
      assert.match(await segment.getAttribute("aria-label"), /^Server: Amsterdam\. Ping \d+ \/ \d+ ms\./)
      await segment.hover()
      const face = card(page).filter({ hasText: "Amsterdam" })
      await face.waitFor()
      const text = (await face.innerText()).replace(/\s+/g, " ")
      assert.match(text, /Server Amsterdam/)
      assert.match(text, /Ping \d+ \/ \d+ ms/)
      await segment.click()
      await page.waitForTimeout(200)
      assert.equal(await page.locator("[cmdk-list]").count(), 0, "a press opens no server menu")
      assert.equal(await page.locator("[data-slot=card]").count(), 0, "and leaves no card open")
    } finally {
      await close()
    }
  })

  test("a rule's Exit keeps its control and the keys through a change from a live pool to Block and back, whether its segment comes or goes", async () => {
    seedSplit([ruleView("r1", "us", GROUP)])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      const exit = ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" })
      await segmentOf(page, 1).waitFor()
      const control = await exit.elementHandle()
      const widths = async () => [(await exit.boundingBox()).width, (await exitGroup(page, 1).boundingBox()).width]
      const [, groupWide] = await widths()
      for (const to of ["Block", "All Aurora"]) {
        await exit.focus()
        await page.keyboard.press("Enter")
        await opened(page).locator("[cmdk-input]").waitFor()
        await page.keyboard.type(to)
        await page.keyboard.press("Enter")
        await opened(page).waitFor({ state: "detached" })
        await page.waitForTimeout(150)
        assert.equal(await exit.evaluate((el) => el === document.activeElement), true, `the keys on the Exit after ${to}`)
        assert.equal(await page.evaluate((el) => el.isConnected, control), true, `the same control after ${to}`)
      }
      await pickExit(page, 1, "Block")
      await until(async () => (await segmentOf(page, 1).count()) === 0, "Block's Exit stands alone")
      const [alone, groupAlone] = await widths()
      assert.ok(Math.abs(alone - groupAlone) < 1, "alone in its group, the Exit takes the group's whole width")
      assert.ok(groupWide > groupAlone, "the status column went with the card's last status")
      const corners = await exit.evaluate((el) => { const c = getComputedStyle(el); return [c.borderTopLeftRadius, c.borderTopRightRadius, c.borderBottomRightRadius, c.borderBottomLeftRadius] })
      assert.deepEqual(corners, Array(4).fill("0px"), "flush in its row: no corner of its own")
    } finally {
      await close()
    }
  })

  test("the split tile's routes list every rule, however many, and the default after them, in a list that scrolls within its height", async () => {
    const lists = ["us", "community", "ads"]
    seedSplit(Array.from({ length: 14 }, (_, i) => ruleView(`r${i + 1}`, lists[i % 3], i % 2 ? { kind: "block" } : GROUP)))
    const { page, close } = await open("")
    try {
      await splitLine(page).click()
      const rules = routes(page)
      await rules.waitFor()
      assert.equal(await rules.locator(":scope > *").count(), 15, "every rule, none behind a count, and Everything else")
      assert.doesNotMatch(await rules.innerText(), /more/, "no + N more")
      const [last, fallback] = (await routeRows(page)).slice(-2)
      assert.match(last, /^14\D.*Block$/, "each rule by its number, the fourteenth last of them")
      assert.equal(fallback, "Everything elseDirect", "the default after the rules")
      const box = await rules.evaluate((el) => ({ max: getComputedStyle(el).maxHeight, overflow: getComputedStyle(el).overflowY, scrolls: el.scrollHeight > el.clientHeight }))
      const bound = await page.evaluate(() => `${Math.min(24 * parseFloat(getComputedStyle(document.documentElement).fontSize), 0.6 * innerHeight)}px`)
      assert.deepEqual(box, { max: bound, overflow: "auto", scrolls: true }, "bounded at min(24rem, 60vh), and scrolls past its height")
      const at = await rules.boundingBox()
      await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2)
      await page.mouse.wheel(0, 400)
      await until(() => rules.evaluate((el) => el.scrollTop > 0), "the pointer on the routes scrolls them")
      assert.equal(await rules.locator(":scope > *").last().evaluate((el) => { const r = el.getBoundingClientRect(), p = el.parentElement.getBoundingClientRect(); return r.bottom <= p.bottom + 0.5 }), true, "the last rule in sight")
    } finally {
      await close()
    }
  })

  test("the split tile's status row counts its rules while all carries, and says the worst of the rest: offline before moving before checked", async () => {
    const on = (id, list, rest) => ruleView(id, list, GROUP, rest)
    seedSplit([on("r1", "us"), on("r2", "community"), on("r3", "ads")])
    daemon.set({ catalogue: daemon.catalogue().map((s) => (s.id === "l-ams" ? { ...s, health: { ...s.health, verdict: "failed" } } : s)) })
    const { page, close } = await open("")
    try {
      const words = async () => shownWords(splitLine(page))
      await until(async () => (await words()) === "Direct 3 rules", "every rule carries, on a server that fails or not: the dot says that")
      daemon.changeRule("tv", "r1", { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null })
      await until(async () => (await words()) === "Direct 1 offline", "a rule offline")
      assert.equal(await toneOf(splitLine(page).getByText("1 offline", { exact: true })), "bad")
      await dot(tile(page, "Apple TV"), "Direct · 1 rule offline").waitFor()
      for (const id of ["r1", "r2", "r3"]) daemon.changeRule("tv", id, { status: "serving", downReason: null, server: "l-fra", appliedServer: "l-ams", pending: true })
      for (const id of ["r1", "r2", "r3"]) daemon.changeRule("tv", id, { appliedServer: "l-fra" })
      await until(async () => (await words()) === "Direct Switching…", "moving")
      for (const id of ["r1", "r2", "r3"]) daemon.changeRule("tv", id, { status: "checking", server: null, appliedServer: null, pending: false })
      await until(async () => (await words()) === "Direct Checking…", "checked")
    } finally {
      await close()
    }
  })

  test("the pipeline says it is checked top to bottom, and its tester names the rule a destination takes, the lower ones it shadows, UDP's domain rule, an offline exit and a refusal, on a 360px phone too", async () => {
    const down = { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null, applied: { kind: "down", reason: "confirmedDead" } }
    seedSplit([ruleView("r1", "ads", { kind: "block" }), ruleView("r2", "us", GROUP, down), ruleView("r3", "community", { kind: "direct" })])
    daemon.set(seedRules(US, { ...COMMUNITY, list: { ...COMMUNITY.list, matches: { domains: ["domain:video.example"], ips: [] } } }, ADS))
    const { page, close } = await open("split-routes/sr-tv", { width: 360 })
    try {
      await main(page).getByText("Checked top to bottom · first match wins", { exact: true }).waitFor()
      const query = main(page).getByRole("textbox", { name: "Test a domain or IPv4" })
      const verdict = main(page).locator("[data-slot=match-verdict]")
      await query.fill("WWW.Video.Example.")
      await page.keyboard.press("Enter")
      await verdict.waitFor()
      assert.equal(await verdict.innerText(), "www.video.example · TCP: Matches Rule 2 (US streaming) → All Aurora is offline; matching traffic is blocked.")
      assert.equal(await ruleAt(page, 2).getAttribute("data-match"), "winner")
      assert.equal(await ruleAt(page, 3).getAttribute("data-match"), "shadowed")
      await ruleAt(page, 3).getByText("Shadowed by rule 2", { exact: true }).waitFor()
      assert.deepEqual(JSON.parse(requests("POST", "api/rule-lists/match").at(-1).body), { query: "WWW.Video.Example." })
      await ruleAt(page, 2).getByRole("button", { name: /^Actions for rule 2/ }).click()
      await menuItem(page, "Move down").click()
      await until(async () => (await verdict.innerText()).endsWith("Matches Rule 2 (Community) → Direct · also in Rule 3 (shadowed)."), "the verdict follows the rules' order with no new test")
      assert.equal(requests("POST", "api/rule-lists/match").length, 1)
      await main(page).getByRole("radio", { name: "UDP" }).click()
      await until(async () => (await verdict.innerText()).includes("Domains match TCP only (UDP 443 is blocked; other UDP ports go to Everything else: Direct)."), "UDP's domain rule")
      assert.equal(await main(page).locator("[data-match]").count(), 0, "no rule takes it")
      await query.fill("1.1.1.1")
      await page.keyboard.press("Enter")
      await until(async () => (await verdict.innerText()).includes("Matches Rule 3 (US streaming)"), "an address matches on UDP too")
      await query.fill("10.1.2.3")
      await page.keyboard.press("Enter")
      await main(page).locator("[data-slot=match-tester]").getByText("Private IPs never match rule lists", { exact: true }).waitFor()
      assert.equal(await main(page).locator("[data-slot=match-tester]").getByRole("button", { name: "Retry" }).count(), 0, "a refusal is no Retry's to fix")
      await main(page).getByRole("radio", { name: "TCP" }).click()
      await query.fill("nothing.example")
      await page.keyboard.press("Enter")
      await until(async () => (await verdict.innerText().catch(() => "")).endsWith("No rule matched → Everything else (Direct)."), "no rule")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth), false, "no horizontal overflow at 360px")
      assert.equal(await ruleAt(page, 1).getByRole("button", { name: "Remove rule 1, Ads" }).isVisible(), false, "Remove is in the rule's ⋯ on a phone")
    } finally {
      await close()
    }
  })

  test("a group that a split route's rule is on is deleted once the rule is pointed elsewhere there", async () => {
    daemon.set({ groups: new Map([...daemon.groups().map((g) => [g.id, g]), ["de", groupView("de", 1, { name: "Germany", members: rule([], ["DE"]) })]]) })
    seedSplit([ruleView("r1", "us", { kind: "group", group: "de" })])
    daemon.changeSplitRoute("sr-tv", {})
    const { page, close } = await open("groups/de")
    try {
      await page.getByRole("button", { name: "Delete Germany" }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete Germany?" })
      const exit = doomed.getByRole("combobox", { name: "Exit of Home (US streaming)" })
      assert.equal(await shownWords(exit), "Select new exit")
      await exit.click()
      await opened(page).getByRole("option", { name: "Block", exact: true }).click()
      await until(() => doomed.getByRole("button", { name: "Delete", exact: true }).isEnabled(), "Delete enables")
      assert.deepEqual(srSent(), { name: "Home", default: { kind: "direct" }, rules: [{ id: "r1", list: "us", exit: { kind: "block" } }] })
      await doomed.getByRole("button", { name: "Delete", exact: true }).click()
      await until(() => daemon.group("de") === undefined, "the group goes")
    } finally {
      await close()
    }
  })

  test("a source's delete offers no replacement it takes with it: the source, its servers, the groups it removes, or All servers it empties", async () => {
    addSecondSource()
    seedSplit([ruleView("r1", "us", { kind: "server", server: "l-fra" })])
    daemon.changeSplitRoute("sr-tv", {})
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      const exit = usedBy.getByRole("combobox", { name: "Exit of Home (US streaming)" })
      await exit.click()
      await opened(page).locator('[data-value^="server:"]').first().waitFor()
      const values = await opened(page).locator("[cmdk-item]").evaluateAll((els) => els.map((el) => el.getAttribute("data-value")))
      const aurora = new Set(daemon.catalogue().filter((l) => l.source === "aurora").map((l) => `server:${l.id}`))
      assert.deepEqual(values.filter((v) => aurora.has(v) || v === "source:aurora" || v === "group:all-aurora"), [], "nothing the delete takes is offered")
      assert.ok(values.includes("source:acme") && values.includes("all") && values.some((v) => v.startsWith("server:")), `what stays is offered: ${values}`)
    } finally {
      await close()
    }
  })

  test("a source's delete that empties All servers offers no All servers in its place", async () => {
    seedSplit([ruleView("r1", "us", { kind: "all" })])
    daemon.changeSplitRoute("sr-tv", {})
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      await page.getByRole("alertdialog").getByRole("combobox", { name: "Exit of Home (US streaming)" }).click()
      await opened(page).getByRole("option", { name: "Block", exact: true }).waitFor()
      assert.equal(await opened(page).locator('[data-value="all"]').count(), 0)
    } finally {
      await close()
    }
  })

  test("a source with a server a split route's rule is on lists that split route, and a move names the rule in Events", async () => {
    seedSplit([ruleView("r1", "us", { kind: "server", server: "l-fra" })])
    const moved = (id, owner, slots) => ({ id, owner, slots, intent: 1, from: { kind: "direct" }, to: { kind: "up", server: "l-fra" }, reason: "failureMove", evidence: [], requestedAt: new Date().toISOString(), appliedAt: new Date().toISOString() })
    daemon.set({ switches: [moved("e1", { kind: "rule", slot: "tv", rule: "r1" }, ["tv"]), moved("e2", { kind: "rule", slot: "tv", rule: "old" }, ["tv"]), moved("e3", { kind: "builtin", builtin: "all" }, ["eu", "tv"])] })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      await usedBy.getByRole("combobox", { name: "Exit of Home (US streaming)" }).waitFor()
      await usedBy.getByRole("combobox", { name: "Exit of EU", exact: true }).waitFor()
      await page.goto(`${daemon.url}events`)
      for (const words of ["Apple TV (US streaming)", "Apple TV (Removed rule)", "EU and Apple TV"]) await page.getByText(words, { exact: true }).waitFor()
      await page.goto(`${daemon.url}servers`)
      const carries = rowOf(page, "Frankfurt").locator('[aria-label^="In use: "]').filter({ hasText: "Apple TV" })
      await until(async () => (await carries.getAttribute("aria-label").catch(() => "")) === "In use: Apple TV (US streaming), Single server", "the server says which rule it carries, a single server's never Direct")
      assert.equal(await shownWords(carries), "Apple TV · US streaming", "the slot, then the rule's list")
    } finally {
      await close()
    }
  })
})

describe("All servers", () => {
  const exitMenu = async (page) => {
    await tile(page, "EU").getByRole("combobox", { name: "Exit of EU" }).click()
    await opened(page).getByRole("option").first().waitFor()
  }
  const headings = (page) => opened(page).locator("[cmdk-group-heading]").evaluateAll((els) => els.map((el) => el.textContent.replace(/PingStability$/, "").trim()))
  const all = (page) => opened(page).locator('[cmdk-item][data-value="all"]')

  test("isn't offered with one source, and with two is first under Sources, after Groups, with how many servers it has", async () => {
    const { page, close } = await open("")
    try {
      await exitMenu(page)
      assert.deepEqual(await headings(page), ["Groups", "Sources", "Single servers · No failover"])
      assert.equal(await all(page).count(), 0)
      await page.keyboard.press("Escape")
      addSecondSource()
      daemon.refreshDocument("acme")
      await until(async () => (await nav(page).getByRole("link").filter({ hasText: "Acme" }).count()) === 1, "the second source")
      await exitMenu(page)
      assert.deepEqual(await headings(page), ["Groups", "Sources", "Single servers · No failover"], "with no heading of its own")
      assert.match((await all(page).innerText()).replace(/\s+/g, " "), /^All servers · 15 9 \/ 13 ms/)
      await page.keyboard.type("Netherlands")
      await until(async () => (await opened(page).getByRole("option").filter({ hasText: "Amsterdam · Aurora" }).count()) === 1, "a server is found by its country's name")
    } finally {
      await close()
    }
  })

  test("picked, its line reads the server the daemon chose for it, read-only: no menu of its servers to switch", async () => {
    addSecondSource()
    seedSplit([ruleView("r1", "us", { kind: "all" })], { def: { kind: "all" } })
    const { page, close } = await open("")
    try {
      await exitMenu(page)
      await all(page).click()
      await until(() => daemon.slot("eu").exit.kind === "all", "EU is on All servers")
      assert.deepEqual(slotSent(-1, "eu"), { kind: "setExit", exit: { kind: "all" }, duration: "always" })
      const line = tile(page, "EU").locator("[data-slot=slot-line]")
      await until(async () => / ms$/.test((await line.innerText()).trim()), "EU's line names its server and its ping")
      assert.equal(await line.locator("[role=combobox], [aria-haspopup]").count(), 0, "nothing on it opens a menu")
      await line.click()
      await page.waitForTimeout(200)
      assert.equal(await page.locator("[cmdk-list]").count(), 0, "a press on it opens no server menu")
      assert.equal(requests("POST", "api/built-ins/all/preferred/l-par").length, 0)
    } finally {
      await close()
    }
  })

  test("picked with no server left it stays in sight, not to be picked and with no page to open", async () => {
    daemon.set({ catalogue: [], groups: new Map(), slots: new Map([["eu", { ...slotView("eu", 3, { name: "EU", exit: { kind: "all" } }), status: "failed", downReason: "noUsableServer", server: null, appliedServer: null }]]) })
    const { page, close } = await open("")
    try {
      const line = tile(page, "EU").locator("[data-slot=slot-line]")
      await until(async () => (await line.innerText()) === "No servers", "the tile says it")
      assert.equal(await line.getByRole("link").count(), 0)
      await exitMenu(page)
      assert.equal(await all(page).getAttribute("aria-disabled"), "true")
      assert.equal((await all(page).innerText()).replace(/\s+/g, " ").trim(), "All servers No servers")
      assert.equal(await all(page).getByRole("link").count(), 0)
    } finally {
      await close()
    }
  })

  test("keeps the source whose servers are the last it has", async () => {
    daemon.changeSlot("eu", { exit: { kind: "all" } })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      assert.equal(await shownWords(usedBy.getByRole("combobox", { name: "Exit of EU" })), "All servers")
      assert.match(await shownWords(usedBy.getByRole("listitem")), /^EU\b/)
    } finally {
      await close()
    }
  })
})

describe("how sure Stability is", () => {
  const health = (patch) => { const base = server("x", "x", "NL", 20).health; return { ...base, ...patch } }
  const seed = () => daemon.set({
    catalogue: [
      server("l-ams", "Amsterdam", "NL", 15, { health: health({ factor: 1.04 }) }),
      server("l-fra", "Frankfurt", "DE", 9, { health: health({ factor: 1.25, incidents7d: 0, seenWorking7dMs: 2 * 3600e3 }) }),
      server("l-par", "Paris", "FR", 19, { health: health({ factor: 1.25, verdict: "unknown", checkedAt: null, current: false, seenWorking7dMs: null }) }),
    ],
  })
  const mark = (within) => within.locator("[data-slot=bars]")
  const drawn = (within) => mark(within).evaluate((el) => ({ confidence: el.dataset.confidence, lit: el.dataset.lit ?? null, words: el.textContent, width: el.getBoundingClientRect().width, height: el.getBoundingClientRect().height, bars: [...el.children].map((b) => b.getBoundingClientRect().height) }))
  const heard = (within) => mark(within).locator("xpath=ancestor::button").getAttribute("aria-label")

  test("a server measured has its bars, one with a little on record dimmed bars, and one never checked the dash, each in the same room and heard as what it is", async () => {
    seed()
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await rowOf(page, "Amsterdam").waitFor()
      assert.deepEqual(await drawn(rowOf(page, "Amsterdam")), { confidence: "measured", lit: "4", words: "", width: 18, height: 12, bars: [3, 6, 9, 12] })
      assert.deepEqual(await drawn(rowOf(page, "Frankfurt")), { confidence: "low", lit: "2", words: "", width: 18, height: 12, bars: [3, 6, 9, 12] })
      assert.deepEqual(await drawn(rowOf(page, "Paris")), { confidence: "none", lit: null, words: "—", width: 18, height: 12, bars: [] })
      assert.equal(await heard(rowOf(page, "Amsterdam")), "Stability 4 of 4. No failure in the last 7 days. Seen working 7 days.")
      assert.equal(await heard(rowOf(page, "Frankfurt")), "Limited history. No failure in the last 7 days. Seen working 2 hours.")
      assert.equal(await heard(rowOf(page, "Paris")), "Stability not checked yet.")
      await mark(rowOf(page, "Frankfurt")).hover()
      await until(async () => (await card(page).innerText().catch(() => "")) === "Limited history\nFailures\n0\nSeen working\n2h", "its card")
      assert.equal(await toneOf(card(page).getByText("Limited history", { exact: true })), "muted")
    } finally {
      await close()
    }
  })

  test("the header's card draws and names all five marks", async () => {
    seed()
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await page.locator("thead").getByRole("button", { name: "Stability", exact: true }).hover()
      const legend = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Moderate" })
      await legend.waitFor()
      assert.equal((await legend.innerText()).replace("—", "").replace(/\s+/g, " ").trim(), "High Moderate Low Limited history Not checked")
      assert.deepEqual(await legend.locator("[data-slot=bars]").evaluateAll((els) => els.map((el) => `${el.dataset.confidence} ${el.dataset.lit ?? "—"}`)), ["measured 4", "measured 2", "measured 0", "low 2", "none —"])
    } finally {
      await close()
    }
  })

  test("a row outside a group dims its mark with the row, and the Exit menu's pool with no server to speak of draws only the ping dash", async () => {
    seed()
    daemon.set({ groups: new Map([["de", groupView("de", 1, { name: "Germany", members: rule([], ["DE"]) }, ["eu"], daemon.catalogue())], ["far", { ...groupView("far", 1, { name: "Far", members: rule([], ["DE"]) }, [], daemon.catalogue()), firstChoice: "l-unread" }]]) })
    const { page, close } = await open("groups/de", { width: 1280 })
    try {
      await page.getByRole("button", { name: /^Show \d+ other servers?$/ }).click()
      const cell = rowOf(page, "Amsterdam").locator("td").filter({ has: page.locator("[data-slot=bars]") })
      assert.equal(await toneOf(cell), "muted")
      await page.goto(daemon.url)
      await board(page).getByRole("combobox", { name: "Exit of EU" }).click()
      const far = opened(page).getByRole("option").filter({ hasText: "Far" })
      await far.waitFor()
      assert.equal(await far.locator("[data-slot=bars]").count(), 0)
      assert.match(await far.innerText(), /—/, "the ping's dash")
    } finally {
      await close()
    }
  })
})

describe("a routing profile's new split route", () => {
  /** A profile of a Block bucket and two Proxy ones, whose default is `defaultExit`. */
  const seedProfile = (defaultExit) => {
    const source = ruleSource("roscom", "RoscomVPN", { url: "https://lists.example/roscomvpn.json", holds: { kind: "profile", profileName: "RoscomVPN", order: ["block", "proxy", "direct"], defaultExit } })
    const lists = [
      pickedList("p-block", "RoscomVPN · Block sites", "roscom", { kind: "bucket", bucket: "BlockSites" }, { entries: 743 }),
      pickedList("p-proxy", "RoscomVPN · Proxy sites", "roscom", { kind: "bucket", bucket: "ProxySites" }, { entries: 1210 }),
      pickedList("p-pip", "RoscomVPN · Proxy IPs", "roscom", { kind: "bucket", bucket: "ProxyIp" }, { entries: 0, ipCount: 512 }),
    ]
    daemon.set(seedRules({ source, lists }))
  }

  test("opens on its rules in their order, Block taken, its proxies and Everything else a server's to pick and said so once edited", async () => {
    seedProfile("proxy")
    const { page, close } = await open("split-route/new?fromProfile=roscom", { width: 1280 })
    try {
      await ruleAt(page, 3).waitFor()
      assert.equal(await main(page).locator("[data-slot=proxy-all]").count(), 0, "no Proxy exit for all over the rules")
      assert.deepEqual(await Promise.all([1, 2, 3].map((n) => shownWords(ruleAt(page, n).getByRole("combobox", { name: `Exit of rule ${n}` })))), ["Block", "Select exit", "Select exit"])
      await main(page).getByText("Complete rule 2 to create", { exact: true }).waitFor()
      await pickExit(page, 2, "Amsterdam")
      await pickExit(page, 3, "Amsterdam")
      await main(page).getByText("Pick Everything else's exit to create", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("a profile whose default is Direct opens with Everything else on Direct", async () => {
    seedProfile("direct")
    const { page, close } = await open("split-route/new?fromProfile=roscom", { width: 1280 })
    try {
      await ruleAt(page, 3).waitFor()
      assert.equal(await shownWords(main(page).locator("section[aria-label=Default]").getByRole("combobox")), "Direct")
    } finally {
      await close()
    }
  })
})
