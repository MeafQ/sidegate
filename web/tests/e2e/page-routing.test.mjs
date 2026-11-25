// The page end to end against the fake daemon: rule lists, a slot's rules, All servers, and how sure Stability is.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, remoteRuleList, ruleList, ruleView, server, slotView } from "./fake-daemon.mjs"
import { BASE, board, card, daemon, dot, nav, open, opened, requests, rowOf, rule, servePage, shownWords, tile, toast, toneOf, until } from "./page-harness.mjs"

servePage()

const GROUP = { kind: "group", group: "all-aurora" }
const US = ruleList("us", "US streaming", "video.example\n1.1.1.1/32\n")
const COMMUNITY = remoteRuleList("community", "Community", { entries: 1500 })
const ADS = ruleList("ads", "Ads", "ads.example\n")
const seedLists = (...lists) => daemon.set({ ruleLists: new Map(lists.map((l) => [l.id, l])) })
/** Apple TV on Direct, with `rules`, beside EU on All Aurora. */
const seedTv = (rules = [], patch = {}) => {
  seedLists(US, COMMUNITY, ADS)
  const tv = { ...slotView("tv", 1, { name: "Apple TV", exit: { kind: "direct" }, rules }), createdAt: new Date(Date.now() + 60_000).toISOString(), ...patch }
  daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["tv", tv]]) })
}
/** The second source, whose servers join Aurora's. */
const addSecondSource = () => daemon.addAcme()

const sheet = (page) => page.getByRole("dialog", { name: "Apple TV", exact: true })
const ruleAt = (page, n) => sheet(page).getByRole("listitem", { name: `Rule ${n}`, exact: true })
const openRules = async (page) => {
  await tile(page, "Apple TV").locator("[data-slot=rules-bar]").or(tile(page, "Apple TV").getByRole("button", { name: "Split routing for Apple TV" })).click()
  await sheet(page).waitFor()
}
const pickList = async (page, n, name) => {
  await ruleAt(page, n).getByRole("combobox", { name: `Rule list of rule ${n}` }).click()
  await opened(page).getByRole("option").filter({ hasText: name }).click()
}
const pickExit = async (page, n, name) => {
  await ruleAt(page, n).getByRole("combobox", { name: `Exit of rule ${n}` }).click()
  await opened(page).getByRole("option").filter({ hasText: name }).first().click()
}
/** A menu that a pick closed has gone, so the next key is the sheet's. */
const menuGone = (page) => page.locator("[data-slot=popover-content]").waitFor({ state: "detached" })
const save = (page) => sheet(page).getByRole("button", { name: "Save", exact: true })
const puts = (id = "tv") => requests("PUT", `api/slots/${id}`)
const sent = (n = -1, id = "tv") => JSON.parse(puts(id).at(n).body)
const lists = (page) => page.getByRole("table", { name: "Rule lists" })
const listRow = (page, name) => lists(page).getByRole("row").filter({ hasText: name })
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true })
const bar = (page) => tile(page, "Apple TV").locator("[data-slot=rules-bar]")
const discards = (page) => page.getByRole("alertdialog", { name: "Discard changes?" })

describe("rule lists", () => {
  test("the list's entry opens the page, empty with its one action, and an add of pasted entries stays on it, its refused line named as the daemon names it", async () => {
    const { page, close } = await open("")
    try {
      await nav(page).getByRole("link", { name: "Rule lists", exact: true }).click()
      await page.getByRole("heading", { name: "Rule lists", level: 1 }).waitFor()
      await page.getByText("No rule lists", { exact: true }).waitFor()
      await page.getByRole("button", { name: "Add rule list" }).click()
      const add = dialog(page, "Add rule list")
      const text = add.getByRole("textbox", { name: "URL or entries" })
      assert.equal(await text.getAttribute("placeholder"), "https://…\nexample.com\n1.1.1.1/32")
      const press = add.getByRole("button", { name: "Add", exact: true })
      await text.fill("video.example\n10.0.0.1\n")
      assert.equal(await press.isDisabled(), true, "a list needs a name")
      await add.getByRole("textbox", { name: "Name" }).fill("US streaming")
      await add.getByRole("img", { name: "2 entries" }).waitFor()
      await press.click()
      await add.getByText("Private IP range on line 2", { exact: true }).waitFor()
      await text.fill("video.example\n1.1.1.1/32\n")
      await press.click()
      await add.waitFor({ state: "detached" })
      await listRow(page, "US streaming").waitFor()
      assert.equal(new URL(page.url()).pathname, `${BASE}rule-lists`)
      const [made] = daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(`${BASE}api/rule-lists/`) && r.status === 200)
      assert.deepEqual([made.ifNoneMatch, JSON.parse(made.body)], ["*", { name: "US streaming", origin: { kind: "manual", text: "video.example\n1.1.1.1/32\n" } }])
      assert.match(await nav(page).getByRole("link", { name: /^Rule lists/ }).innerText(), /Rule lists\s+1/, "counted from one")
      const entries = listRow(page, "US streaming").getByRole("button", { name: /^2/ })
      await entries.hover()
      await until(async () => (await card(page).innerText().catch(() => "")) === "Domains\n1\nIPv4 / CIDR\n1", "the count's card")
      assert.ok((await listRow(page, "US streaming").innerText()).includes("Manual"))
    } finally {
      await close()
    }
  })

  test("an add of a URL offers how often to fetch it, and its row waits for its first fetch, then says what came", async () => {
    seedLists(US)
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Add rule list" }).click()
      const add = dialog(page, "Add rule list")
      const text = add.getByRole("textbox", { name: "URL or entries" })
      await add.getByRole("textbox", { name: "Name" }).fill("us STREAMING")
      await add.getByText("Name in use", { exact: true }).waitFor()
      await add.getByRole("textbox", { name: "Name" }).fill("Community")
      assert.equal(await add.getByRole("radiogroup", { name: "Refresh" }).count(), 0)
      await text.fill("http://lists.example/a")
      await add.getByText("Must start with https://", { exact: true }).waitFor()
      await text.fill("https://lists.example/a")
      await add.getByRole("img", { name: "URL" }).waitFor()
      assert.equal(await add.getByRole("radio", { name: "6h" }).getAttribute("aria-checked"), "true", "six hours unless another is picked")
      await add.getByRole("radio", { name: "12h" }).click()
      await add.getByRole("button", { name: "Add", exact: true }).click()
      const row = listRow(page, "Community")
      await row.getByLabel("Fetching…").first().waitFor()
      const { id, origin } = [...(await fetch(`${daemon.url}api/state`).then((r) => r.json())).ruleLists].find((l) => l.name === "Community")
      assert.equal(origin.refreshEverySeconds, 43_200)
      daemon.fetchedList(id, { domainCount: 1500, ipCount: 40, skipped: 2000 })
      await row.getByText("1.5k", { exact: true }).waitFor()
      assert.ok((await row.innerText()).includes("2k skipped"), "most of it skipped is said beside it")
      daemon.fetchedList(id, { failureCode: "rules_too_large" })
      await row.getByRole("button", { name: "Refresh failing: Routing rules exceed core limit" }).first().waitFor()
      assert.equal(await toneOf(nav(page).getByText("Refresh failing", { exact: true })), "warn", "the list's entry says it")
      await page.setViewportSize({ width: 390, height: 844 })
      assert.equal(await page.getByRole("button", { name: "Menu", exact: true }).locator(".bg-warning, .bg-destructive").count(), 0, "and the Menu button's dot leaves it out")
    } finally {
      await close()
    }
  })

  test("a fetched list's refresh spins until the daemon has checked since, on a phone under its name and in its menu's place", async () => {
    seedLists(COMMUNITY)
    const { page, close } = await open("rule-lists", { width: 390 })
    try {
      const row = listRow(page, "Community")
      await row.getByRole("button", { name: "More for Community" }).click()
      await page.getByRole("menuitem", { name: "Refresh" }).click()
      await row.getByText("Refreshing…", { exact: true }).waitFor()
      assert.equal(await row.getByRole("button", { name: "More for Community" }).getAttribute("aria-busy"), "true")
      await until(() => requests("POST", "api/rule-lists/community/refresh").some((r) => r.status === 202), "the refresh is asked for")
      daemon.fetchedList("community", {})
      await row.getByText("Refreshing…", { exact: true }).waitFor({ state: "detached" })
      daemon.fetchedList("community", { failureCode: "http_503" })
      await row.getByRole("button", { name: "Refresh failing: HTTP 503" }).first().click()
      await page.getByRole("button", { name: "Retry" }).click()
      await until(() => requests("POST", "api/rule-lists/community/refresh").length === 2, "Retry asks again")
      const scrolls = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
      assert.equal(scrolls, false, "nothing runs past a phone's screen")
    } finally {
      await close()
    }
  })

  test("a pasted list's edit loads its text, says which slots it reconnects, and is refused over another tab's save until it has been told of it", async () => {
    seedTv([ruleView("r1", "us", GROUP)])
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Edit US streaming" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByText("Used by Apple TV · Saving reconnects active connections", { exact: true }).waitFor()
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) === "video.example\n1.1.1.1/32\n", "the list's text")
      const press = edit.getByRole("button", { name: "Save", exact: true })
      assert.equal(await press.isDisabled(), true, "nothing to save")
      await text.fill("video.example\nmusic.example\n")
      daemon.changeRuleList("us", { name: "America", text: "theirs.example\n" })
      await until(async () => (await edit.getByRole("textbox", { name: "Name" }).inputValue()) === "America", "the page sees the other tab's save")
      assert.equal(await text.inputValue(), "video.example\nmusic.example\n", "and keeps what was typed")
      await press.click()
      await toast(page, "changed in another tab").waitFor()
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

  test("a rename of a pasted list sends no text, and a fetched one's URL is shown only when asked for", async () => {
    seedLists(US, COMMUNITY)
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Edit US streaming" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByRole("textbox", { name: "Entries" }).waitFor()
      await edit.getByRole("textbox", { name: "Name" }).fill("Streams")
      await edit.getByRole("button", { name: "Save", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(JSON.parse(requests("PUT", "api/rule-lists/us")[0].body), { name: "Streams", origin: { kind: "manual", text: null } })
      await page.getByRole("button", { name: "Edit Community" }).click()
      assert.equal(requests("GET", "api/rule-lists/community/url").length, 0)
      await edit.getByText(/^Active: 1500 domains, 0 IPs · Updated/).waitFor()
      await edit.getByRole("button", { name: "Show URL" }).click()
      await until(async () => (await edit.getByRole("textbox", { name: "URL" }).inputValue()) === "https://lists.example/community", "the URL, asked for")
      await edit.getByRole("radio", { name: "Off" }).click()
      await edit.getByRole("button", { name: "Save", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(JSON.parse(requests("PUT", "api/rule-lists/community")[0].body), { name: "Community", origin: { kind: "remote", url: null, refreshEverySeconds: 21_600, paused: true } })
    } finally {
      await close()
    }
  })

  test("a list a rule matches on is deleted once its rule is removed there, and its slot keeps its others", async () => {
    seedTv([ruleView("r1", "us", GROUP), ruleView("r2", "ads", { kind: "block" })])
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Delete US streaming" }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete US streaming?" })
      const remove = doomed.getByRole("button", { name: "Delete", exact: true })
      assert.equal(await remove.isDisabled(), true)
      await doomed.getByText("Used by 1 rule. Removing a rule saves immediately and reconnects active connections.", { exact: true }).waitFor()
      assert.equal(await shownWords(doomed.getByRole("listitem")), "Apple TV · US streaming Remove rule")
      await doomed.getByRole("button", { name: "Remove rule" }).click()
      await until(() => remove.isEnabled(), "Delete enables in place")
      assert.deepEqual(sent().rules, [{ id: "r2", list: "ads", exit: { kind: "block" } }])
      await remove.click()
      await doomed.waitFor({ state: "detached" })
      assert.equal(daemon.ruleList("us"), undefined)
      assert.equal(await listRow(page, "US streaming").count(), 0)
    } finally {
      await close()
    }
  })

  test("removing a rule over a slot another tab changed says what is stored, and Keep mine removes that rule alone", async () => {
    seedTv([ruleView("r1", "us", GROUP), ruleView("r2", "ads", { kind: "block" })])
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Delete US streaming" }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete US streaming?" })
      await doomed.getByRole("button", { name: "Remove rule" }).waitFor()
      const theirs = [ruleView("r1", "us", { kind: "block" }), ruleView("r2", "ads", { kind: "direct" })]
      daemon.changeSlot("tv", { name: "Television", rules: theirs }, { announce: false })
      await doomed.getByRole("button", { name: "Remove rule" }).click()
      await toast(page, "changed to US streaming → Block").getByRole("button", { name: "Keep mine" }).click()
      await until(() => puts().some((r) => r.status === 200), "Keep mine is taken")
      assert.deepEqual(sent(), { name: "Television", exit: { kind: "direct" }, rules: [{ id: "r2", list: "ads", exit: { kind: "direct" } }] })
    } finally {
      await close()
    }
  })
})

describe("a slot's rules", () => {
  test("from its tile's icon to a saved order: each rule's list and Exit, no list twice, sent with no id of the page's, and the tile's bar over the default", async () => {
    seedTv()
    const { page, close } = await open("")
    try {
      await tile(page, "Apple TV").getByRole("button", { name: "Split routing for Apple TV" }).click()
      await until(() => new URL(page.url()).search === "?rules=tv", "its own address")
      await sheet(page).getByText("No routing rules", { exact: true }).waitFor()
      await sheet(page).getByText("Traffic follows the default exit.", { exact: true }).waitFor()
      await sheet(page).getByRole("button", { name: "Close", exact: true }).last().waitFor()
      await sheet(page).getByRole("button", { name: "Add rule" }).click()
      const picker = ruleAt(page, 1).getByRole("combobox", { name: "Rule list of rule 1" })
      assert.equal(await picker.evaluate((el) => el === document.activeElement), true, "its list is next")
      assert.deepEqual([await picker.innerText(), await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).innerText()], ["Select rule list", "Select exit"])
      assert.equal(await save(page).isDisabled(), true)
      await pickList(page, 1, "US streaming")
      await pickExit(page, 1, "All Aurora")
      await sheet(page).getByText(/^Unsaved changes/).waitFor()
      await sheet(page).getByText("Applies when no rule matches", { exact: true }).waitFor()
      await sheet(page).getByRole("button", { name: "Add rule" }).click()
      await ruleAt(page, 2).getByRole("combobox", { name: "Rule list of rule 2" }).click()
      const taken = opened(page).getByRole("option").filter({ hasText: "US streaming" })
      assert.equal(await taken.getAttribute("aria-disabled"), "true")
      assert.match(await taken.innerText(), /Used/)
      await opened(page).getByRole("option").filter({ hasText: "Ads" }).click()
      assert.equal(await save(page).isDisabled(), true, "a rule with no Exit holds Save back")
      await pickExit(page, 2, "Block")
      await ruleAt(page, 2).getByRole("button", { name: "Move rule 2, Ads up" }).click()
      const down = ruleAt(page, 1).getByRole("button", { name: "Move rule 1, Ads down" })
      assert.equal(await down.evaluate((el) => el === document.activeElement), true, "at the top the focus goes to the arrow that still moves")
      await save(page).click()
      await sheet(page).getByText(/^Unsaved changes/).waitFor({ state: "detached" })
      assert.deepEqual(sent(), { name: "Apple TV", exit: { kind: "direct" }, rules: [{ list: "ads", exit: { kind: "block" } }, { list: "us", exit: GROUP }] })
      assert.equal(puts()[0].ifMatch, '"1"')
      await ruleAt(page, 1).getByText("Traffic dropped", { exact: true }).waitFor()
      await ruleAt(page, 2).getByRole("button", { name: /^Server of All Aurora/ }).waitFor()
      await sheet(page).getByText("Direct to WAN", { exact: true }).waitFor()
      await sheet(page).getByRole("button", { name: "Close", exact: true }).last().click()
      await sheet(page).waitFor({ state: "detached" })
      assert.equal(new URL(page.url()).search, "")
      assert.equal(await shownWords(bar(page)), "2 rules")
      await dot(tile(page, "Apple TV"), "Serving (1 rule)").waitFor()
      assert.equal(await tile(page, "Apple TV").getByRole("button", { name: /^Split routing/ }).count(), 0)
      await tile(page, "Apple TV").getByText("Default ·", { exact: true }).waitFor()
      await bar(page).hover()
      await until(async () => /Ads → Block\s+US streaming → All Aurora\s+15 ms/.test((await card(page).innerText().catch(() => "")).replaceAll("\n", " ")), "the bar's card")
    } finally {
      await close()
    }
  })

  test("a second Save follows the first with no conflict, its new rule keeping the id the daemon gave it", async () => {
    seedTv()
    const { page, close } = await open("?rules=tv")
    try {
      await sheet(page).getByRole("button", { name: "Add rule" }).click()
      await pickList(page, 1, "Ads")
      await pickExit(page, 1, "Block")
      await save(page).click()
      await sheet(page).getByText(/^Unsaved changes/).waitFor({ state: "detached" })
      const { id } = daemon.slot("tv").rules[0]
      await pickExit(page, 1, "Direct")
      await save(page).click()
      await sheet(page).getByText(/^Unsaved changes/).waitFor({ state: "detached" })
      assert.deepEqual(sent().rules, [{ id, list: "ads", exit: { kind: "direct" } }])
      assert.deepEqual(puts().map((r) => [r.ifMatch, r.status]), [['"1"', 200], ['"2"', 200]])
    } finally {
      await close()
    }
  })

  test("unsaved rules ask before they are left by Escape, the Back button and a link, and Discard in the sheet puts them back and stays", async () => {
    seedTv([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("")
    try {
      await openRules(page)
      await pickExit(page, 1, "Direct")
      await menuGone(page)
      await page.keyboard.press("Escape")
      await discards(page).getByRole("button", { name: "Keep editing" }).click()
      await discards(page).waitFor({ state: "detached" })
      await sheet(page).getByText(/^Unsaved changes/).waitFor()
      await page.goBack()
      await discards(page).getByRole("button", { name: "Keep editing" }).click()
      await until(() => new URL(page.url()).search === "?rules=tv", "Back is undone")
      assert.equal(await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).innerText(), "Direct")
      await sheet(page).getByRole("link", { name: "Manage rule lists" }).click()
      await discards(page).getByRole("button", { name: "Keep editing" }).click()
      await sheet(page).getByRole("button", { name: "Discard", exact: true }).click()
      await sheet(page).getByText(/^Unsaved changes/).waitFor({ state: "detached" })
      assert.equal(await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).innerText(), "Block", "put back in place")
      assert.equal(await discards(page).count(), 0)
      await pickExit(page, 1, "Direct")
      await page.goBack()
      await discards(page).getByRole("button", { name: "Discard", exact: true }).click()
      await sheet(page).waitFor({ state: "detached" })
      assert.equal(new URL(page.url()).search, "")
      assert.equal(puts().length, 0, "nothing was sent")
    } finally {
      await close()
    }
  })

  test("an edit put back by hand is nothing to save, so what another tab saves next shows as it comes", async () => {
    seedTv([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("?rules=tv")
    try {
      await pickExit(page, 1, "Direct")
      await sheet(page).getByText(/^Unsaved changes/).waitFor()
      await pickExit(page, 1, "Block")
      await sheet(page).getByText(/^Unsaved changes/).waitFor({ state: "detached" })
      daemon.changeSlot("tv", { rules: [ruleView("r1", "ads", { kind: "direct" })] })
      await until(async () => (await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).innerText()) === "Direct", "the other tab's")
      assert.equal(await sheet(page).getByText(/^Unsaved changes/).count(), 0)
    } finally {
      await close()
    }
  })

  test("while another write of the slot is out its rules take no edit, and the sheet closes as ever", async () => {
    seedTv([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("")
    try {
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/tv", async (route) => { await held; await route.continue() })
      await tile(page, "Apple TV").getByRole("combobox", { name: "Exit of Apple TV" }).click()
      await opened(page).getByRole("option", { name: "Block", exact: true }).click()
      await openRules(page)
      assert.equal(await sheet(page).getByRole("button", { name: "Remove rule 1, Ads" }).isDisabled(), true)
      assert.equal(await sheet(page).getByText(/^Unsaved changes/).count(), 0, "it isn't the sheet's")
      await sheet(page).getByRole("button", { name: "Close", exact: true }).last().click()
      await sheet(page).waitFor({ state: "detached" })
      release()
    } finally {
      await close()
    }
  })

  test("removing a rule moves the focus to its neighbour's Remove, and from the last to Add rule", async () => {
    seedTv([ruleView("r1", "ads", { kind: "block" }), ruleView("r2", "us", { kind: "direct" })])
    const { page, close } = await open("?rules=tv")
    try {
      const focused = (locator) => until(() => locator.evaluate((el) => el === document.activeElement), "the focus")
      await ruleAt(page, 1).getByRole("button", { name: "Remove rule 1, Ads" }).click()
      await focused(ruleAt(page, 1).getByRole("button", { name: "Remove rule 1, US streaming" }))
      await page.keyboard.press("Enter")
      await focused(sheet(page).getByRole("button", { name: "Add rule" }))
      await save(page).click()
      await sheet(page).getByText(/^Unsaved changes/).waitFor({ state: "detached" })
      assert.deepEqual(sent().rules, [])
    } finally {
      await close()
    }
  })

  test("while its Save is out nothing is edited and nothing leaves", async () => {
    seedTv([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("")
    try {
      await openRules(page)
      await pickExit(page, 1, "Direct")
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/tv", async (route) => { await held; await route.continue() })
      await save(page).click()
      await until(async () => (await save(page).getAttribute("aria-busy")) === "true", "Save is out")
      await page.keyboard.press("Escape")
      await page.goBack()
      await page.waitForTimeout(200)
      assert.equal(await discards(page).count(), 0, "nothing is asked of a Save that is out")
      assert.equal(await sheet(page).isVisible(), true)
      assert.equal(new URL(page.url()).search, "?rules=tv")
      for (const name of ["Remove rule 1, Ads", "Discard"]) assert.equal(await sheet(page).getByRole("button", { name, exact: true }).isDisabled(), true, name)
      assert.equal(await sheet(page).getByRole("button", { name: "Close", exact: true }).isDisabled(), true)
      release()
      await sheet(page).getByText(/^Unsaved changes/).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("a Save over another tab's is a conflict that keeps the edits, and the next Save lands over it with the other tab's name", async () => {
    seedTv([ruleView("r1", "ads", { kind: "block" })])
    const { page, close } = await open("?rules=tv")
    try {
      await pickExit(page, 1, "Direct")
      daemon.changeSlot("tv", { name: "Television", exit: { kind: "block" } })
      const renamed = page.getByRole("dialog", { name: "Television", exact: true })
      await renamed.waitFor()
      const press = renamed.getByRole("button", { name: "Save", exact: true })
      await press.click()
      await toast(page, "changed in another tab").waitFor()
      const [at, over] = [await press.boundingBox(), await toast(page, "changed in another tab").boundingBox()]
      assert.ok(at.y + at.height <= over.y, "Save stands clear of the toast, which stays until it is pressed or dismissed")
      assert.deepEqual([daemon.slot("tv").rules[0].exit.kind, daemon.slot("tv").exit.kind], ["block", "block"])
      await press.click()
      await renamed.getByText(/^Unsaved changes/).waitFor({ state: "detached" })
      assert.deepEqual(sent(), { name: "Television", exit: { kind: "block" }, rules: [{ id: "r1", list: "ads", exit: { kind: "direct" } }] })
      assert.deepEqual(puts().map((r) => [r.ifMatch, r.status]), [['"1"', 412], ['"2"', 200]])
    } finally {
      await close()
    }
  })

  test("what the daemon refuses of the rules stands in the sheet, and the edits stay", async () => {
    seedTv()
    daemon.set({ rulesTooLarge: true })
    const { page, close } = await open("?rules=tv")
    try {
      await sheet(page).getByRole("button", { name: "Add rule" }).click()
      await pickList(page, 1, "Ads")
      await pickExit(page, 1, "Block")
      await save(page).click()
      await sheet(page).getByRole("alert").filter({ hasText: "Routing rules exceed core limit" }).waitFor()
      assert.equal(await toast(page, "").count(), 0)
      await ruleAt(page, 1).waitFor()
    } finally {
      await close()
    }
  })

  test("a list made from a rule's picker is that rule's, and a rule on one still being fetched, or whose first fetch failed, can't be saved", async () => {
    seedTv()
    const { page, close } = await open("?rules=tv")
    try {
      await sheet(page).getByRole("button", { name: "Add rule" }).click()
      await ruleAt(page, 1).getByRole("combobox", { name: "Rule list of rule 1" }).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "Name" }).fill("Fresh")
      await add.getByRole("textbox", { name: "URL or entries" }).fill("https://lists.example/fresh")
      await add.getByRole("button", { name: "Add", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await until(async () => (await ruleAt(page, 1).getByRole("combobox", { name: "Rule list of rule 1" }).innerText()) === "Fresh", "the rule has it")
      await ruleAt(page, 1).getByText("Fetching list…").waitFor()
      await pickExit(page, 1, "Block")
      assert.equal(await save(page).isDisabled(), true)
      const { id } = (await fetch(`${daemon.url}api/state`).then((r) => r.json())).ruleLists.find((l) => l.name === "Fresh")
      daemon.fetchedList(id, { failureCode: "timeout" })
      await ruleAt(page, 1).getByText("Initial fetch failed", { exact: true }).waitFor()
      await ruleAt(page, 1).getByRole("button", { name: "Retry" }).click()
      await until(() => requests("POST", `api/rule-lists/${id}/refresh`).length === 1, "Retry asks")
      daemon.fetchedList(id, { domainCount: 3 })
      await until(() => save(page).isEnabled(), "Save enables once the list has entries")
    } finally {
      await close()
    }
  })

  test("with no list at all the empty sheet makes the first, and its rule waits for its Exit", async () => {
    seedTv()
    seedLists()
    const { page, close } = await open("?rules=tv")
    try {
      await sheet(page).getByRole("button", { name: "Create rule list" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "Name" }).fill("First")
      await add.getByRole("textbox", { name: "URL or entries" }).fill("first.example")
      await add.getByRole("button", { name: "Add", exact: true }).click()
      await add.waitFor({ state: "detached" })
      const exit = ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" })
      await until(() => exit.evaluate((el) => el === document.activeElement), "its Exit is next")
      assert.equal(await ruleAt(page, 1).getByRole("combobox", { name: "Rule list of rule 1" }).innerText(), "First")
    } finally {
      await close()
    }
  })

  test("each rule says what it does now, and nothing of it while anything is unsaved", async () => {
    const down = { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null, applied: { kind: "down", reason: "confirmedDead" } }
    seedTv([
      ruleView("r1", "us", { kind: "server", server: "l-fra" }, { listPending: true }), ruleView("r2", "community", GROUP, down),
      ruleView("r3", "ads", { kind: "block" }, { pending: true, applied: { kind: "down", reason: "unselected" } }),
    ])
    const { page, close } = await open("?rules=tv")
    try {
      assert.equal((await shownWords(ruleAt(page, 1).locator("[data-slot=rule-line]"))), "No failover 9 / 13 ms · Update pending")
      await ruleAt(page, 2).getByRole("button", { name: "Server of All Aurora: No server up · traffic blocked" }).waitFor()
      await ruleAt(page, 3).getByText("Applying…").waitFor()
      daemon.changeRule("tv", "r3", { pending: false, applied: { kind: "down", reason: "unselected" } })
      await until(async () => (await shownWords(ruleAt(page, 3).locator("[data-slot=rule-line]"))) === "—", "not applied, it claims nothing")
      daemon.changeRule("tv", "r2", { ...down, status: "checking", downReason: null })
      await ruleAt(page, 2).getByLabel("Checking servers…").first().waitFor()
      await pickExit(page, 3, "Direct")
      assert.equal(await shownWords(ruleAt(page, 1).locator("[data-slot=rule-line]")), "No failover")
      assert.equal(await ruleAt(page, 2).locator("[data-slot=rule-line]").count(), 0)
    } finally {
      await close()
    }
  })

  test("the tile's bar says the worst of its rules, offline before failing before moving before checked", async () => {
    const on = (id, list, rest) => ruleView(id, list, GROUP, rest)
    seedTv([on("r1", "us"), on("r2", "community"), on("r3", "ads")])
    daemon.set({ catalogue: daemon.catalogue().map((s) => (s.id === "l-ams" ? { ...s, health: { ...s.health, verdict: "failed" } } : s)) })
    const { page, close } = await open("")
    try {
      const words = async () => shownWords(bar(page))
      await until(async () => (await words()) === "3 rules 3 failing", "servers that fail")
      daemon.changeRule("tv", "r1", { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null })
      await until(async () => (await words()) === "3 rules 1 rule offline", "a rule offline")
      assert.equal(await toneOf(bar(page).getByText("1 rule offline", { exact: true })), "bad")
      await dot(tile(page, "Apple TV"), "Direct · 1 rule offline").waitFor()
      for (const id of ["r1", "r2", "r3"]) daemon.changeRule("tv", id, { status: "serving", downReason: null, server: "l-fra", appliedServer: "l-ams", pending: true })
      for (const id of ["r1", "r2", "r3"]) daemon.changeRule("tv", id, { appliedServer: "l-fra" })
      await until(async () => (await words()) === "3 rules Switching…", "moving")
      for (const id of ["r1", "r2", "r3"]) daemon.changeRule("tv", id, { status: "checking", server: null, appliedServer: null, pending: false })
      await until(async () => (await words()) === "3 rules Checking…", "checked")
    } finally {
      await close()
    }
  })

  test("the sheet's warning is the whole slot's: its VPN Client, and every route offline with the tunnel closed", async () => {
    const dead = { status: "failed", downReason: "confirmedDead", server: null, appliedServer: null }
    seedTv([ruleView("r1", "us", GROUP, dead)], { exit: GROUP, ...dead, runtime: { phase: "closed", applied: { kind: "down", reason: "confirmedDead" }, networkId: "n1", networkEstablished: false, errorCode: null } })
    const { page, close } = await open("?rules=tv")
    try {
      const warning = sheet(page).locator("[data-slot=routing-warning]")
      await until(async () => (await warning.innerText()) === "All exits offline — VPN Client closed (UniFi fallback applies)", "closed")
      daemon.changeSlot("tv", { unifi: { ...daemon.slot("tv").unifi, client: "disabled" } })
      daemon.set({ slots: new Map(daemon.slots().map((s) => [s.id, s.id === "tv" ? { ...s, unifi: { ...s.unifi, client: "disabled" } } : s])) })
      daemon.changeRule("tv", "r1", {})
      await until(async () => (await warning.innerText()) === "VPN Client disabled", "its VPN Client first")
    } finally {
      await close()
    }
  })

  test("how matching works expands inline with a row each", async () => {
    seedTv()
    const { page, close } = await open("?rules=tv")
    try {
      await sheet(page).getByText("First matching rule wins", { exact: true }).waitFor()
      const toggle = sheet(page).getByRole("button", { name: /^How matching works/ })
      await toggle.click()
      const panel = sheet(page).locator("[data-slot=matching-help]")
      await panel.waitFor()
      assert.equal(await panel.locator("[data-slot=row]").count(), 4, "four rows")
      const shown = await panel.innerText()
      for (const words of ["Order", "Domains & UDP", "Offline exits", "Reconnects"]) assert.ok(shown.includes(words), words)
    } finally {
      await close()
    }
  })

  test("an address whose slot isn't there is the board's, and on a phone the sheet is the screen's width with no sideways scroll", async () => {
    seedTv([ruleView("r1", "us", GROUP)])
    const { page, close } = await open("?rules=gone", { width: 360 })
    try {
      await until(() => new URL(page.url()).search === "", "the board's own address")
      await openRules(page)
      await until(async () => { const box = await sheet(page).boundingBox(); return box.x === 0 && box.width === 360 }, "the sheet is the screen's width")
      const inner = await ruleAt(page, 1).boundingBox()
      assert.ok(inner.x >= 0 && inner.x + inner.width <= 360, JSON.stringify(inner))
      const button = await ruleAt(page, 1).getByRole("button", { name: "Remove rule 1, US streaming" }).boundingBox()
      assert.ok(button.width >= 36 && button.height >= 36, `${button.width}×${button.height}`)
      daemon.changeSlot("tv", null)
      await sheet(page).waitFor({ state: "detached" })
      await until(() => new URL(page.url()).search === "", "gone with its slot")
    } finally {
      await close()
    }
  })

  test("a group that a rule is on is deleted once the rule is pointed elsewhere there", async () => {
    daemon.set({ groups: new Map([...daemon.groups().map((g) => [g.id, g]), ["de", groupView("de", 1, { name: "Germany", members: rule([], ["DE"]) })]]) })
    seedTv([ruleView("r1", "us", { kind: "group", group: "de" })])
    daemon.changeSlot("tv", {})
    const { page, close } = await open("groups/de")
    try {
      await page.getByRole("button", { name: "Delete Germany" }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete Germany?" })
      const exit = doomed.getByRole("combobox", { name: "Exit of Apple TV (US streaming)" })
      assert.equal(await shownWords(exit), "Choose new exit")
      await exit.click()
      await opened(page).getByRole("option", { name: "Block", exact: true }).click()
      await until(() => doomed.getByRole("button", { name: "Delete", exact: true }).isEnabled(), "Delete enables")
      assert.deepEqual(sent(), { name: "Apple TV", exit: { kind: "direct" }, rules: [{ id: "r1", list: "us", exit: { kind: "block" } }] })
      await doomed.getByRole("button", { name: "Delete", exact: true }).click()
      await until(() => daemon.group("de") === undefined, "the group goes")
    } finally {
      await close()
    }
  })

  test("a source with a server a rule is on lists that rule, and a move names the rule in Events", async () => {
    seedTv([ruleView("r1", "us", { kind: "server", server: "l-fra" })])
    const moved = (id, owner, slots) => ({ id, owner, slots, intent: 1, from: { kind: "direct" }, to: { kind: "up", server: "l-fra" }, reason: "failureMove", evidence: [], requestedAt: new Date().toISOString(), appliedAt: new Date().toISOString() })
    daemon.set({ switches: [moved("e1", { kind: "rule", slot: "tv", rule: "r1" }, ["tv"]), moved("e2", { kind: "rule", slot: "tv", rule: "old" }, ["tv"]), moved("e3", { kind: "builtin", builtin: "all" }, ["eu", "tv"])] })
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      await usedBy.getByRole("combobox", { name: "Exit of Apple TV (US streaming)" }).waitFor()
      await usedBy.getByRole("combobox", { name: "Exit of EU", exact: true }).waitFor()
      await page.goto(`${daemon.url}events`)
      for (const words of ["Apple TV (US streaming)", "Apple TV (Removed rule)", "EU and Apple TV"]) await page.getByText(words, { exact: true }).waitFor()
      await page.goto(`${daemon.url}servers`)
      await until(async () => (await rowOf(page, "Frankfurt").innerText()).includes("Apple TV (US streaming)"), "the server says which rule it carries")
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
  const headings = (page) => opened(page).locator("[cmdk-group-heading]").evaluateAll((els) => els.map((el) => el.textContent.trim()))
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
      assert.match((await all(page).innerText()).replace(/\s+/g, " "), /^All servers · 15 Failover across all sources 9 \/ 13 ms/)
      await page.keyboard.type("Netherlands")
      await until(async () => (await opened(page).getByRole("option").filter({ hasText: "Amsterdam · Aurora" }).count()) === 1, "a server is found by its country's name")
    } finally {
      await close()
    }
  })

  test("picked, its line opens every server, ends in View servers, and a press moves the slots on it by hand", async () => {
    addSecondSource()
    seedTv([ruleView("r1", "us", { kind: "all" })], { exit: { kind: "all" }, ...slotView("tv", 1, { name: "Apple TV", exit: { kind: "all" }, rules: [] }), rules: [ruleView("r1", "us", { kind: "all" })] })
    const { page, close } = await open("")
    try {
      await exitMenu(page)
      await all(page).click()
      await until(() => daemon.slot("eu").exit.kind === "all", "EU is on All servers")
      assert.deepEqual(sent(-1, "eu"), { name: "EU", exit: { kind: "all" }, rules: [] })
      const line = tile(page, "EU").getByRole("button", { name: /^Server of All servers/ })
      await line.click()
      assert.match((await opened(page).locator("[cmdk-group-heading]").innerText()).replace(/\s+/g, " "), /^All servers · EU and Apple TV/, "each slot once")
      await opened(page).getByRole("img", { name: "In use: EU, Apple TV, Apple TV (US streaming)" }).waitFor()
      const way = opened(page).getByRole("link", { name: "View servers" })
      await way.waitFor()
      await opened(page).getByRole("option").filter({ hasText: "Paris" }).click()
      await until(() => requests("POST", "api/built-ins/all/preferred/l-par").some((r) => r.status === 200), "the press")
      await until(async () => /Paris/.test(await line.innerText()), "landed")
      await tile(page, "EU").getByText("Manual override", { exact: true }).waitFor()
      assert.equal(daemon.slot("tv").rules[0].appliedServer, "l-par", "its rules move with it")
      await line.click()
      await opened(page).getByRole("link", { name: "View servers" }).click()
      await until(() => new URL(page.url()).pathname === `${BASE}servers`, "View servers")
      assert.match((await rowOf(page, "Paris").innerText()).replace(/\n,/g, ","), /EU via All servers, Apple TV via All servers, Apple TV \(US streaming\) via All servers/)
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
      assert.match(await shownWords(usedBy.getByRole("listitem")), /^EU · Default/)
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

  test("a server measured has its bars, one with a little on record two muted bars over dots, and one never checked the dash, each in the same room and heard as what it is", async () => {
    seed()
    const { page, close } = await open("servers", { width: 1280 })
    try {
      await rowOf(page, "Amsterdam").waitFor()
      assert.deepEqual(await drawn(rowOf(page, "Amsterdam")), { confidence: "measured", lit: "4", words: "", width: 22, height: 14, bars: [4, 7, 10, 14] })
      const fra = await drawn(rowOf(page, "Frankfurt"))
      assert.deepEqual({ confidence: fra.confidence, lit: fra.lit, words: fra.words, height: fra.height, bars: fra.bars }, { confidence: "low", lit: "2", words: "<6h", height: 18, bars: [] })
      assert.deepEqual(await drawn(rowOf(page, "Paris")), { confidence: "none", lit: null, words: "—", width: 22, height: 14, bars: [] })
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
      const legend = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "7-day stability · based on health checks" })
      await legend.waitFor()
      assert.equal((await legend.innerText()).replace("—", "").replace(/\s+/g, " ").trim(), "7-day stability · based on health checks High Moderate Low <6h Limited history Not checked")
      assert.deepEqual(await legend.locator("[data-slot=bars]").evaluateAll((els) => els.map((el) => `${el.dataset.confidence} ${el.dataset.lit ?? "—"}`)), ["measured 4", "measured 2", "measured 0", "low 2", "none —"])
    } finally {
      await close()
    }
  })

  test("a row outside a group keeps its mark in full ink, and the Exit menu's pool with no server to speak of says so and draws no dash there", async () => {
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
      await far.getByText("No server", { exact: true }).waitFor()
      assert.equal(await far.locator("[data-slot=bars]").count(), 0)
      assert.match(await far.innerText(), /—/, "the ping's dash")
    } finally {
      await close()
    }
  })
})
