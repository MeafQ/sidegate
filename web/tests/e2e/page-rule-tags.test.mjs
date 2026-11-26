// The page end to end against the fake daemon: a rule list of tags picked from a geosite.dat or geoip.dat bundle.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { GEOSITE, remoteRuleList } from "./fake-daemon.mjs"
import { daemon, nav, open, requests, servePage, toast, until } from "./page-harness.mjs"

servePage()

const SITE_URL = "https://cdn.example/v2fly/geosite.dat"
const lists = (page) => page.getByRole("table", { name: "Rule lists" })
const listRow = (page, name) => lists(page).getByRole("row").filter({ hasText: name })
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true })
const tags = (scope) => scope.getByRole("group", { name: "Tags", exact: true })
const tagBox = (scope, name) => tags(scope).getByRole("checkbox", { name: new RegExp(`^${name}\\b`) })
const summary = (scope) => scope.locator("[data-slot=tag-picker] [aria-live=polite]")
const sent = (method, path, n = -1) => JSON.parse(requests(method, path).at(n).body)
const chips = (scope) => scope.getByRole("list", { name: "Picked tags" }).getByRole("listitem").allInnerTexts()
const inspectingIn = (scope) => scope.getByRole("status").filter({ hasText: "Inspecting…" })
const added = () => daemon.log().filter((r) => r.method === "PUT" && r.path.includes("api/rule-lists/") && r.status === 200)

describe("a rule list of a bundle's tags", () => {
  test("a pasted geosite.dat URL is read at once, its tags filtered and picked under a cap, its Name suggested, and the list made of them", async () => {
    daemon.set({ listFetchMs: 400 })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Add rule list" }).click()
      const add = dialog(page, "Add rule list")
      const press = add.getByRole("button", { name: "Add", exact: true })
      await add.getByRole("textbox", { name: "URL or entries" }).fill(SITE_URL)
      await add.getByRole("status").filter({ hasText: "Inspecting…" }).waitFor()
      await tags(add).waitFor()
      assert.deepEqual(sent("POST", "api/rule-lists/inspect"), { url: SITE_URL })
      assert.equal(await add.getByRole("textbox", { name: "Tags" }).getAttribute("placeholder"), "Filter 4 tags…")
      assert.equal(await press.isDisabled(), true, "a bundle's list needs a tag")
      await add.getByRole("radiogroup", { name: "Refresh" }).waitFor()

      await add.getByRole("textbox", { name: "Tags" }).fill("TUBE")
      assert.equal(await tags(add).getByRole("checkbox").count(), 1, "the filter keeps the tags it names")
      await tagBox(add, "youtube").click()
      assert.equal(await summary(add).innerText(), "1 selected → 1 list · 401 domains")
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "Youtube", "a Name no one typed follows the tags")
      await add.getByRole("button", { name: "Clear filter" }).click()
      await tagBox(add, "netflix").click()
      assert.equal(await summary(add).innerText(), "2 selected → 1 list · 521 domains")
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "Youtube +1")
      await add.getByRole("list", { name: "Picked tags" }).getByRole("button", { name: "Remove youtube" }).click()
      assert.equal(await tagBox(add, "youtube").getAttribute("aria-checked"), "false", "a chip's X unticks its tag")
      await tagBox(add, "youtube").click()
      await add.getByRole("textbox", { name: "Name" }).fill("Streaming")
      await tagBox(add, "google").click()
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "Streaming", "a typed Name stays")
      await tagBox(add, "google").click()

      await press.click()
      await add.waitFor({ state: "detached" })
      const [made] = added()
      assert.deepEqual(JSON.parse(made.body), { name: "Streaming", origin: { kind: "remote", url: SITE_URL, refreshEverySeconds: 21_600, paused: false, selection: { kind: "geoTags", tags: ["netflix", "youtube"] } } })
      const row = listRow(page, "Streaming")
      await row.getByText("521", { exact: true }).waitFor()
      const origin = row.getByText("Remote · netflix, youtube", { exact: true })
      assert.equal(await origin.getAttribute("title"), "netflix, youtube")
    } finally {
      await close()
    }
  })

  test("Select all stops at 64 tags and says so, and an Add of a single list's URL sends no tags and reads nothing first", async () => {
    const many = { format: "geoip", tags: Array.from({ length: 70 }, (_, i) => ({ name: `t${String(i).padStart(2, "0")}`, domains: 0, ips: 2, skipped: 0 })) }
    daemon.set({ listBundles: new Map([["https://cdn.example/big.dat", many]]) })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Add rule list" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "URL or entries" }).fill("https://cdn.example/big.dat")
      await add.getByRole("button", { name: "Select all" }).click()
      assert.equal(await summary(add).innerText(), "64 selected → 1 list · 128 IPs")
      await add.getByText("At most 64 tags per list", { exact: true }).waitFor()
      assert.equal(await tagBox(add, "t69").isDisabled(), true, "past the cap a tag can't be ticked")
      await add.getByRole("button", { name: "Clear", exact: true }).click()
      assert.equal(await summary(add).innerText(), "Pick at least one")

      const before = requests("POST", "api/rule-lists/inspect").length
      await add.getByRole("textbox", { name: "URL or entries" }).fill("https://lists.example/plain.txt")
      await add.getByRole("textbox", { name: "Name" }).fill("Plain")
      await add.getByRole("button", { name: "Add", exact: true }).click()
      await add.waitFor({ state: "detached" })
      assert.equal(requests("POST", "api/rule-lists/inspect").length, before, "a URL that is no .dat file is read by its Add alone")
      assert.equal(JSON.parse(added().at(-1).body).origin.selection, null)
      assert.equal(await listRow(page, "Plain").getByText("Remote", { exact: true }).count(), 1)
    } finally {
      await close()
    }
  })

  test("an Add of a bundle whose URL doesn't say so is refused for its tags, which are then read and picked", async () => {
    daemon.set({ listBundles: new Map([["https://cdn.example/latest", GEOSITE]]) })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Add rule list" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "Name" }).fill("Ads")
      await add.getByRole("textbox", { name: "URL or entries" }).fill("https://cdn.example/latest")
      const press = add.getByRole("button", { name: "Add", exact: true })
      await press.click()
      await add.getByText("Pick tags from this bundle", { exact: true }).waitFor()
      await tagBox(add, "category-ads-all").click()
      assert.equal(await add.getByText("Pick tags from this bundle", { exact: true }).count(), 0, "a tick answers the refusal")
      assert.equal(await tags(add).locator("label").filter({ hasText: "category-ads-all" }).getAttribute("title"), "12 skipped (keywords, regular expressions or IPv6)", "a tag's skipped lines are in its title")
      await press.click()
      await add.waitFor({ state: "detached" })
      assert.deepEqual(JSON.parse(added().at(-1).body).origin.selection, { kind: "geoTags", tags: ["category-ads-all"] })
    } finally {
      await close()
    }
  })

  test("a failed read says why, and Retry reads again", async () => {
    daemon.set({ listFetchAnswer: "http_404" })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Add rule list" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "URL or entries" }).fill(SITE_URL)
      await add.getByText("Couldn't read the URL: HTTP 404", { exact: true }).waitFor()
      daemon.set({ listFetchAnswer: null })
      await add.getByRole("button", { name: "Retry" }).click()
      await tags(add).waitFor()
      assert.equal(requests("POST", "api/rule-lists/inspect").length, 2)
    } finally {
      await close()
    }
  })

  test("a stored list's tags show in its editor, a Save of its name sends them again, and Change tags reads them by the list's id", async () => {
    const yt = remoteRuleList("yt", "YouTube", { entries: 401, tags: ["youtube"], url: SITE_URL })
    daemon.set({ ruleLists: new Map([[yt.id, yt]]) })
    const { page, close } = await open("rule-lists")
    try {
      await listRow(page, "YouTube").getByText("Remote · youtube", { exact: true }).waitFor()
      await page.getByRole("button", { name: "Edit YouTube" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByRole("list", { name: "Tags" }).getByText("youtube", { exact: true }).waitFor()
      await edit.getByRole("textbox", { name: "Name" }).fill("YT")
      await edit.getByRole("button", { name: "Save", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-lists/yt"), { name: "YT", origin: { kind: "remote", url: null, refreshEverySeconds: 21_600, paused: false, selection: { kind: "geoTags", tags: ["youtube"] } } })
      assert.equal(requests("POST", "api/rule-lists/inspect").length, 0, "nothing is read for a Save that keeps the tags")

      await page.getByRole("button", { name: "Edit YT" }).click()
      const again = dialog(page, "Edit rule list")
      await again.getByRole("button", { name: "Change tags" }).click()
      await tags(again).waitFor()
      assert.deepEqual(sent("POST", "api/rule-lists/inspect"), { listId: "yt" }, "the stored URL stays on the gateway")
      assert.equal(await tagBox(again, "youtube").getAttribute("aria-checked"), "true", "the stored tags are ticked")
      await tagBox(again, "netflix").click()
      await again.getByRole("button", { name: "Save", exact: true }).click()
      await again.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-lists/yt").origin.selection, { kind: "geoTags", tags: ["netflix", "youtube"] })
      await listRow(page, "YT").getByText("521", { exact: true }).waitFor()
      assert.equal(requests("GET", "api/rule-lists/yt/url").length, 0, "the URL was never read to change the tags")
    } finally {
      await close()
    }
  })

  test("a stored list's new .dat URL is read for its own tags, and Save waits for one", async () => {
    const plain = remoteRuleList("plain", "Plain")
    daemon.set({ ruleLists: new Map([[plain.id, plain]]) })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Edit Plain" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByRole("textbox", { name: "URL" }).fill("https://cdn.example/geoip.dat")
      await tags(edit).waitFor()
      assert.deepEqual(sent("POST", "api/rule-lists/inspect"), { url: "https://cdn.example/geoip.dat" })
      const save = edit.getByRole("button", { name: "Save", exact: true })
      assert.equal(await save.isDisabled(), true)
      await tagBox(edit, "telegram").click()
      assert.equal(await summary(edit).innerText(), "1 selected → 1 list · 22 IPs")
      await save.click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-lists/plain").origin, { kind: "remote", url: "https://cdn.example/geoip.dat", refreshEverySeconds: 21_600, paused: false, selection: { kind: "geoTags", tags: ["telegram"] } })
    } finally {
      await close()
    }
  })

  test("a URL typed and emptied again lets go of the tags, so a Save over another writer's tags keeps theirs", async () => {
    const yt = remoteRuleList("yt", "YouTube", { entries: 401, tags: ["youtube"], url: SITE_URL })
    daemon.set({ ruleLists: new Map([[yt.id, yt]]) })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Edit YouTube" }).click()
      const edit = dialog(page, "Edit rule list")
      const field = edit.getByRole("textbox", { name: "URL" })
      await field.fill("https://lists.example/other.txt")
      await field.fill("")
      await edit.getByRole("list", { name: "Tags" }).getByText("youtube", { exact: true }).waitFor()
      await edit.getByRole("textbox", { name: "Name" }).fill("YT")
      daemon.changeRuleList("yt", { origin: { ...daemon.ruleList("yt").origin, selection: { kind: "geoTags", tags: ["netflix"] } } })
      await edit.getByRole("list", { name: "Tags" }).getByText("netflix", { exact: true }).waitFor()
      const save = edit.getByRole("button", { name: "Save", exact: true })
      await save.click()
      await toast(page, "changed in another tab").waitFor()
      assert.deepEqual(daemon.ruleList("yt").origin.selection.tags, ["netflix"], "nothing was overwritten unseen")
      await save.click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(requests("PUT", "api/rule-lists/yt").map((r) => [r.ifMatch, r.status]), [['"1"', 412], ['"2"', 200]])
      assert.deepEqual(sent("PUT", "api/rule-lists/yt"), { name: "YT", origin: { kind: "remote", url: null, refreshEverySeconds: 21_600, paused: false, selection: { kind: "geoTags", tags: ["netflix"] } } })
      assert.deepEqual([daemon.ruleList("yt").name, daemon.ruleList("yt").origin.selection.tags], ["YT", ["netflix"]], "the other writer's tags stand")
    } finally {
      await close()
    }
  })

  test("a stored URL that came to hold a bundle offers Pick tags, read by the list's id, and a Save of them keeps the URL", async () => {
    const latest = "https://cdn.example/latest"
    const grown = remoteRuleList("grown", "Grown", { url: latest, fetch: { failures: 1, failureCode: "selection_required" } })
    daemon.set({ ruleLists: new Map([[grown.id, grown]]), listBundles: new Map([[latest, GEOSITE]]) })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Edit Grown" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByRole("button", { name: "Pick tags" }).click()
      await tags(edit).waitFor()
      assert.deepEqual(sent("POST", "api/rule-lists/inspect"), { listId: "grown" }, "the stored URL stays on the gateway")
      const save = edit.getByRole("button", { name: "Save", exact: true })
      assert.equal(await save.isDisabled(), true, "a bundle's list needs a tag")
      await tagBox(edit, "youtube").click()
      await save.click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-lists/grown").origin, { kind: "remote", url: null, refreshEverySeconds: 21_600, paused: false, selection: { kind: "geoTags", tags: ["youtube"] } })
      assert.equal(requests("GET", "api/rule-lists/grown/url").length, 0, "the URL was never read")
      await listRow(page, "Grown").getByText("Remote · youtube", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("Change tags of a stored URL that now holds one list says so and lets a Save drop the tags", async () => {
    const yt = remoteRuleList("yt", "YouTube", { entries: 401, tags: ["youtube"] })
    daemon.set({ ruleLists: new Map([[yt.id, yt]]) })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Edit YouTube" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByRole("button", { name: "Change tags" }).click()
      await edit.getByText("This URL is now a single list", { exact: true }).waitFor()
      assert.deepEqual(sent("POST", "api/rule-lists/inspect"), { listId: "yt" })
      await edit.getByRole("button", { name: "Save", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-lists/yt").origin, { kind: "remote", url: null, refreshEverySeconds: 21_600, paused: false, selection: null })
      assert.equal(requests("PUT", "api/rule-lists/yt").at(-1).status, 200)
      await listRow(page, "YouTube").getByText("Remote", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("no Add goes while a URL is read, and a new read shows nothing of an earlier one", async () => {
    daemon.set({ listFetchMs: 400 })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Add rule list" }).click()
      const add = dialog(page, "Add rule list")
      const press = add.getByRole("button", { name: "Add", exact: true })
      const text = add.getByRole("textbox", { name: "URL or entries" })
      await add.getByRole("textbox", { name: "Name" }).fill("Sites")
      await text.fill(SITE_URL)
      await inspectingIn(add).waitFor()
      assert.equal(await press.isDisabled(), true, "no Add while the tags are read")
      await tags(add).waitFor()
      await text.fill("https://cdn.example/geoip.dat")
      await inspectingIn(add).waitFor()
      await text.fill(SITE_URL)
      assert.equal(await tags(add).count(), 0, "the earlier read of this URL isn't shown while it is read again")
      assert.equal(await inspectingIn(add).count(), 1)
      assert.equal(await press.isDisabled(), true)
      await tags(add).waitFor()
      assert.equal(added().length, 0, "nothing was added")
    } finally {
      await close()
    }
  })

  test("a fresh read of a stored list's tags keeps no pick its bundle dropped, and Save waits for it", async () => {
    const both = remoteRuleList("both", "Both", { tags: ["netflix", "youtube"], url: SITE_URL })
    const shrunk = { format: "geosite", tags: GEOSITE.tags.filter((t) => t.name !== "youtube") }
    daemon.set({ ruleLists: new Map([[both.id, both]]), listBundles: new Map([[SITE_URL, shrunk]]), listFetchMs: 400 })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Edit Both" }).click()
      const edit = dialog(page, "Edit rule list")
      const save = edit.getByRole("button", { name: "Save", exact: true })
      await edit.getByRole("textbox", { name: "Name" }).fill("Streams")
      assert.equal(await save.isDisabled(), false)
      await edit.getByRole("button", { name: "Change tags" }).click()
      await inspectingIn(edit).waitFor()
      assert.equal(await save.isDisabled(), true, "no Save while the tags are read")
      await tags(edit).waitFor()
      assert.deepEqual(await chips(edit), ["netflix"], "the tag the bundle no longer holds is dropped")
      await save.click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-lists/both").origin.selection, { kind: "geoTags", tags: ["netflix"] })
      assert.equal(requests("PUT", "api/rule-lists/both").at(-1).status, 200)
    } finally {
      await close()
    }
  })
})

describe("the list's active entry", () => {
  test("its name is medium weight and its troubles stay regular", async () => {
    const failing = remoteRuleList("f", "Failing", { fetch: { failures: 2, failureCode: "timeout" } })
    daemon.set({ ruleLists: new Map([[failing.id, failing]]) })
    const { page, close } = await open("rule-lists")
    try {
      const entry = nav(page).getByRole("link", { name: /^Rule lists/ })
      const troubles = entry.locator("[data-slot=troubles]")
      await troubles.waitFor()
      const weight = (locator) => locator.evaluate((el) => getComputedStyle(el).fontWeight)
      await until(async () => (await entry.getAttribute("aria-current")) === "page", "the entry is the page's")
      assert.equal(await weight(troubles), "400")
      assert.equal(await weight(entry.locator("[data-slot=item-title] > span").first()), "500")
    } finally {
      await close()
    }
  })
})
