// The page end to end against the fake daemon: a Happ or INCY routing profile's buckets, imported as lists and a split route at once,
// some of them, into a split route's draft, or tracked one by one by a stored list.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { PROFILE, profileBucket, remoteRuleList, ruleList, splitRouteView } from "./fake-daemon.mjs"
import { daemon, holdWrites, open, opened, requests, servePage, toast, until } from "./page-harness.mjs"

servePage()

const URL_ = "https://lists.example/roscomvpn.json"
const DEEPLINK = "Deeplinks can't auto-update — paste the raw JSON profile URL instead"
const seedProfile = (profile = PROFILE, url = URL_) => daemon.set({ listProfiles: new Map([[url, profile]]) })
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true })
const picker = (scope) => scope.locator("[data-slot=profile-picker]")
const bucketBox = (scope, name) => picker(scope).getByRole("checkbox", { name, exact: true })
const checked = (box) => box.getAttribute("aria-checked")
const lists = (page) => page.getByRole("table", { name: "Rule lists" })
const listRow = (page, name) => lists(page).getByRole("row").filter({ hasText: name })
const imports = () => requests("POST", "api/rule-lists/import-profile")
const sentImport = (n = -1) => JSON.parse(imports().at(n).body)
const main = (page) => page.locator("[data-slot=main]")
const ruleAt = (page, n) => main(page).getByRole("listitem", { name: `Rule ${n}`, exact: true })
const listOfRule = (page, n) => ruleAt(page, n).getByRole("combobox", { name: `Rule list of rule ${n}` })
const exitOfRule = (page, n) => ruleAt(page, n).getByRole("combobox", { name: `Exit of rule ${n}` })
/** The one group the fake daemon starts with, as an Exit. */
const AURORA = { kind: "group", group: "all-aurora" }
const pickAurora = async (page, combobox) => {
  await combobox.click()
  await opened(page).getByRole("option").filter({ hasText: "All Aurora" }).first().click()
}
/** Opens New rule list from rule `n`'s list, over a split route's draft. */
const newListFromRule = async (page, n) => {
  await listOfRule(page, n).click()
  await opened(page).getByRole("button", { name: "New rule list…" }).click()
  return dialog(page, "Add rule list")
}
/** Ticks just the buckets named, of a profile's checklist that starts with every one ticked. */
const tickOnly = async (scope, ...names) => {
  await picker(scope).getByRole("checkbox", { name: "Select all" }).click()
  for (const name of names) await bucketBox(scope, name).click()
}
const saveOfDraft = (page) => main(page).getByRole("button", { name: "Save", exact: true })
const openAdd = async (page) => {
  await page.getByRole("button", { name: "Add rule list" }).first().click()
  return dialog(page, "Add rule list")
}

describe("a routing profile", () => {
  test("a happ:// or incy:// deeplink is refused as it is typed, with nothing sent", async () => {
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      const text = add.getByRole("textbox", { name: "URL or entries" })
      await add.getByRole("textbox", { name: "Name" }).fill("Roscom")
      for (const link of ["happ://routing/onadd/eyJOYW1lIjoiUm9zY29tVlBOIn0=", "INCY://routing/add/abc"]) {
        await text.fill(link)
        await add.getByText(DEEPLINK, { exact: true }).waitFor()
        assert.equal(await text.getAttribute("aria-invalid"), "true", link)
        assert.equal(await add.getByRole("button", { name: "Add", exact: true }).isDisabled(), true, link)
      }
      await text.fill(URL_)
      assert.equal(await add.getByText(DEEPLINK, { exact: true }).count(), 0, "an https URL is no deeplink")
      assert.equal(requests("POST", "api/rule-lists/inspect").filter((r) => !r.body.includes(URL_)).length, 0, "no deeplink was read")
      assert.equal(daemon.log().filter((r) => r.method === "PUT" && r.path.includes("api/rule-lists")).length, 0, "nor sent")
    } finally {
      await close()
    }
  })

  test("its .json URL is read at once into a checklist of every bucket ticked, and one press makes the lists and their split route, which opens", async () => {
    seedProfile()
    daemon.set({ listFetchMs: 400 })
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(URL_)
      await add.getByRole("status").filter({ hasText: "Inspecting…" }).waitFor()
      const create = add.getByRole("button", { name: "Create split route", exact: true })
      await picker(add).getByText("Found 4 lists in RoscomVPN", { exact: true }).waitFor()
      assert.deepEqual(JSON.parse(requests("POST", "api/rule-lists/inspect").at(-1).body), { url: URL_ })
      assert.equal(await add.getByRole("textbox", { name: "Name prefix" }).inputValue(), "RoscomVPN", "the prefix follows the profile's name")
      for (const name of ["Block sites", "Proxy sites", "Direct sites", "Direct IPs"]) assert.equal(await checked(bucketBox(add, name)), "true", `${name} starts ticked`)
      assert.equal(await checked(picker(add).getByRole("checkbox", { name: "Select all" })), "true")
      assert.equal(await picker(add).locator("[aria-live=polite]").innerText(), "4 selected")
      assert.equal(await picker(add).locator("[data-bucket=BlockSites]").innerText().then((t) => t.replace(/\s+/g, " ").trim()), "Block sites 743 domains Block")
      assert.match(await picker(add).locator("[data-bucket=DirectIp]").innerText(), /36\.9k IPv4/)
      assert.equal(await checked(add.getByRole("checkbox", { name: "Create split route" })), "true", "two or more buckets make a split route")
      assert.equal(await add.getByRole("textbox", { name: "Split route name" }).inputValue(), "RoscomVPN")
      await add.getByText("Everything else → Proxy exit", { exact: true }).waitFor()
      assert.equal(await create.isDisabled(), true, "the profile proxies, so an Exit is needed")
      const lefts = (slot) => picker(add).locator(`[data-bucket] [data-slot=${slot}]`).evaluateAll((els) => [...new Set(els.map((el) => Math.round(el.getBoundingClientRect().left)))])
      assert.equal((await lefts("bucket-arrow")).length, 1, "every row's arrow stands in one column")
      assert.equal((await lefts("bucket-action")).length, 1, "and every action after it")

      await pickAurora(page, add.getByRole("combobox", { name: "Proxy goes to" }))
      await add.getByText("Everything else → All Aurora", { exact: true }).waitFor()
      assert.match(await picker(add).locator("[data-bucket=ProxySites] [data-slot=bucket-action]").innerText(), /All Aurora/, "the proxied bucket names its Exit")
      await create.click()
      await until(() => page.url().includes("/split-routes/"), "the split route opens")
      assert.deepEqual(sentImport(), {
        url: URL_, refreshEverySeconds: 21_600, paused: false,
        lists: [["Block sites", "BlockSites"], ["Proxy sites", "ProxySites"], ["Direct sites", "DirectSites"], ["Direct IPs", "DirectIp"]].map(([words, bucket]) => ({ name: `RoscomVPN · ${words}`, bucket })),
        splitRoute: { name: "RoscomVPN", proxyExit: AURORA },
      })
      assert.equal(imports().length, 1, "one write")
      assert.ok(imports()[0].idempotencyKey, "under a key")
      const [made] = daemon.splitRoutes()
      assert.deepEqual([made.name, made.default, made.rules.map((r) => r.exit.kind)], ["RoscomVPN", AURORA, ["block", "group", "direct", "direct"]])
      await until(async () => (await listOfRule(page, 1).innerText()) === "RoscomVPN · Block sites", "the route shows its rules")
      assert.equal(await main(page).locator("ol[aria-label=Rules] > li").count(), 4)
    } finally {
      await close()
    }
  })

  test("unticked buckets and no split route add just the lists ticked, named free of those there", async () => {
    seedProfile()
    const taken = ruleList("taken", "RoscomVPN · Block sites", "ads.example\n")
    daemon.set({ ruleLists: new Map([[taken.id, taken]]) })
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(URL_)
      await picker(add).waitFor()
      await bucketBox(add, "Proxy sites").click()
      await bucketBox(add, "Direct sites").click()
      assert.equal(await checked(picker(add).getByRole("checkbox", { name: "Select all" })), "mixed")
      assert.equal(await picker(add).locator("[aria-live=polite]").innerText(), "2 selected")
      await add.getByRole("checkbox", { name: "Create split route" }).click()
      assert.equal(await add.getByRole("textbox", { name: "Split route name" }).count(), 0, "no split route, no fields of one")
      const press = add.getByRole("button", { name: "Add 2 lists", exact: true })
      await bucketBox(add, "Direct IPs").click()
      await add.getByRole("button", { name: "Add 1 list", exact: true }).waitFor()
      await bucketBox(add, "Direct IPs").click()
      await press.click()
      await add.waitFor({ state: "detached" })
      assert.deepEqual(sentImport(), {
        url: URL_, refreshEverySeconds: 21_600, paused: false, splitRoute: null,
        lists: [{ name: "RoscomVPN · Block sites 2", bucket: "BlockSites" }, { name: "RoscomVPN · Direct IPs", bucket: "DirectIp" }],
      })
      assert.equal(daemon.splitRoutes().length, 0)
      await listRow(page, "RoscomVPN · Block sites 2").getByText("Remote · Block sites", { exact: true }).waitFor()
      await listRow(page, "RoscomVPN · Direct IPs").getByText("Remote · Direct IPs", { exact: true }).waitFor()
      assert.ok(page.url().endsWith("rule-lists"), "nothing opens")
    } finally {
      await close()
    }
  })

  test("opened from a split route's rule, it inserts the ticked lists' rules there in the profile's order, Block and Direct taken, Proxy to pick", async () => {
    seedProfile()
    const ads = ruleList("ads", "Ads", "ads.example\n")
    const sr = splitRouteView("sr-tv", 1, { name: "Home", default: { kind: "direct" }, rules: [{ id: "r1", list: "ads", exit: { kind: "block" } }] }, [])
    daemon.set({ ruleLists: new Map([[ads.id, ads]]), splitRoutes: new Map([["sr-tv", sr]]) })
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await main(page).getByRole("button", { name: "Add rule" }).click()
      await listOfRule(page, 2).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "URL or entries" }).fill(URL_)
      await picker(add).waitFor()
      assert.equal(await add.getByRole("checkbox", { name: "Create split route" }).count(), 0, "the draft is the split route")
      await picker(add).getByRole("checkbox", { name: "Select all" }).click()
      assert.equal(await picker(add).locator("[aria-live=polite]").innerText(), "Pick at least one")
      for (const name of ["Block sites", "Proxy sites", "Direct IPs"]) await bucketBox(add, name).click()
      await add.getByRole("button", { name: "Insert 3 rules", exact: true }).waitFor()
      await bucketBox(add, "Proxy sites").click()
      await add.getByRole("button", { name: "Insert 2 rules", exact: true }).waitFor()
      await bucketBox(add, "Proxy sites").click()
      await add.getByRole("button", { name: "Insert 3 rules", exact: true }).click()
      await add.waitFor({ state: "detached" })
      assert.equal(sentImport().splitRoute, null, "lists alone")
      assert.equal(daemon.splitRoutes().length, 1, "no split route made")
      await until(async () => (await listOfRule(page, 2).innerText()) === "RoscomVPN · Block sites", "the clicked rule takes the first")
      assert.deepEqual(await Promise.all([3, 4].map((n) => listOfRule(page, n).innerText())), ["RoscomVPN · Proxy sites", "RoscomVPN · Direct IPs"])
      assert.match(await exitOfRule(page, 2).innerText(), /Block/)
      assert.match(await exitOfRule(page, 3).innerText(), /Select exit/, "a proxy is the owner's to pick")
      assert.match(await exitOfRule(page, 4).innerText(), /Direct/)
      await until(async () => (await page.evaluate(() => document.activeElement?.closest("[data-rule]")?.getAttribute("aria-label"))) === "Rule 3", "focus waits on the Exit to pick")
      await main(page).getByText("Complete rule 3 to save", { exact: true }).waitFor()
      await pickAurora(page, exitOfRule(page, 3))
      await main(page).getByRole("button", { name: "Save", exact: true }).click()
      await until(() => daemon.splitRoute("sr-tv").rules.length === 4, "the route saves its rules")
      assert.deepEqual(daemon.splitRoute("sr-tv").rules.map((r) => r.exit.kind), ["block", "block", "group", "direct"])
    } finally {
      await close()
    }
  })

  test("a stored list keeps its bucket through a rename, and Change bucket reads the profile by the list's id to switch it", async () => {
    seedProfile()
    const blocks = remoteRuleList("bs", "RoscomVPN · Block sites", { entries: 743, bucket: "BlockSites", url: URL_ })
    daemon.set({ ruleLists: new Map([[blocks.id, blocks]]) })
    const { page, close } = await open("rule-lists")
    try {
      await listRow(page, "RoscomVPN · Block sites").getByText("Remote · Block sites", { exact: true }).waitFor()
      await page.getByRole("button", { name: "Edit RoscomVPN · Block sites" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByText("Block sites", { exact: true }).waitFor()
      const url = edit.getByRole("textbox", { name: "URL" })
      await url.fill("https://lists.example/other.txt")
      assert.equal(await edit.getByRole("button", { name: "Change bucket" }).count(), 0, "a new URL picks nothing yet")
      await url.fill("")
      await edit.getByRole("button", { name: "Change bucket" }).waitFor()
      await edit.getByRole("textbox", { name: "Name" }).fill("Roscom blocks")
      await edit.getByRole("button", { name: "Save", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(JSON.parse(requests("PUT", "api/rule-lists/bs").at(-1).body), {
        name: "Roscom blocks", origin: { kind: "remote", url: null, refreshEverySeconds: 21_600, paused: false, selection: { kind: "profileBucket", bucket: "BlockSites" } },
      })
      assert.equal(requests("POST", "api/rule-lists/inspect").length, 0, "nothing is read for a Save that keeps the bucket")

      await page.getByRole("button", { name: "Edit Roscom blocks" }).click()
      const again = dialog(page, "Edit rule list")
      await again.getByRole("button", { name: "Change bucket" }).click()
      const radios = again.getByRole("radiogroup", { name: "Bucket" })
      await radios.waitFor()
      assert.deepEqual(JSON.parse(requests("POST", "api/rule-lists/inspect").at(-1).body), { listId: "bs" }, "the stored URL stays on the gateway")
      assert.equal(await radios.getByRole("radio", { name: "Block sites" }).isChecked(), true)
      await radios.getByRole("radio", { name: "Direct sites" }).check()
      await again.getByRole("button", { name: "Save", exact: true }).click()
      await again.waitFor({ state: "detached" })
      assert.deepEqual(JSON.parse(requests("PUT", "api/rule-lists/bs").at(-1).body).origin.selection, { kind: "profileBucket", bucket: "DirectSites" })
      await listRow(page, "Roscom blocks").getByText("Remote · Direct sites", { exact: true }).waitFor()
      assert.equal(requests("GET", "api/rule-lists/bs/url").length, 0, "the URL was never read")
    } finally {
      await close()
    }
  })

  test("a stored list whose URL now holds one list drops its bucket on Change bucket, and a Save sends none", async () => {
    const blocks = remoteRuleList("bs", "Blocks", { bucket: "BlockSites", url: "https://lists.example/flat.json" })
    daemon.set({ ruleLists: new Map([[blocks.id, blocks]]) })
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Edit Blocks" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByRole("button", { name: "Change bucket" }).click()
      await edit.getByText("This URL is now a single list", { exact: true }).waitFor()
      await edit.getByRole("button", { name: "Save", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.equal(JSON.parse(requests("PUT", "api/rule-lists/bs").at(-1).body).origin.selection, null)
      await listRow(page, "Blocks").getByText("Remote", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("a bucket whose bundle lacks a tag can't be ticked and says which, and what the import skips and ignores opens from its row", async () => {
    seedProfile({ ...PROFILE, buckets: PROFILE.buckets.map((b) => (b.bucket === "ProxySites" ? profileBucket("ProxySites", { domains: 0, missing: ["geosite:twitch-ads"] }) : b)) })
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(URL_)
      await picker(add).waitFor()
      const proxy = bucketBox(add, "Proxy sites")
      assert.deepEqual([await proxy.isDisabled(), await checked(proxy)], [true, "false"])
      await picker(add).getByText("Missing: geosite:twitch-ads", { exact: true }).waitFor()
      assert.equal(await picker(add).locator("[aria-live=polite]").innerText(), "3 selected")
      assert.equal(await checked(picker(add).getByRole("checkbox", { name: "Select all" })), "true", "every bucket that can be ticked is")
      const details = picker(add).getByRole("button", { name: "52 entries skipped · 3 settings ignored" })
      assert.equal(await details.getAttribute("aria-expanded"), "false")
      await details.click()
      assert.equal(await details.getAttribute("aria-expanded"), "true")
      await picker(add).getByText("DnsHosts, FakeDNS, UseChunkFiles", { exact: true }).waitFor()
      await picker(add).getByText("12 skipped", { exact: true }).waitFor()
      await bucketBox(add, "Block sites").click()
      await picker(add).getByRole("button", { name: "40 entries skipped · 3 settings ignored" }).waitFor()
      assert.equal(await picker(add).getByText("12 skipped", { exact: true }).count(), 0, "an unticked bucket skips nothing of the import")
    } finally {
      await close()
    }
  })

  test("a URL whose file doesn't say it is a profile is read once the daemon says it holds many lists, and the typed name stays the prefix", async () => {
    const plain = "https://lists.example/routing"
    seedProfile({ ...PROFILE, name: "", defaultExit: "direct", buckets: [profileBucket("BlockSites", { domains: 4 })] }, plain)
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "Name" }).fill("Mine")
      await add.getByRole("textbox", { name: "URL or entries" }).fill(plain)
      assert.equal(requests("POST", "api/rule-lists/inspect").length, 0, "no .json, so nothing is read first")
      await add.getByRole("button", { name: "Add", exact: true }).click()
      await picker(add).getByText("Found 1 list in routing", { exact: true }).waitFor()
      assert.equal(await add.getByRole("textbox", { name: "Name prefix" }).inputValue(), "Mine")
      assert.equal(await checked(add.getByRole("checkbox", { name: "Create split route" })), "false", "one bucket makes no split route by itself")
      await add.getByRole("button", { name: "Add 1 list", exact: true }).click()
      await add.waitFor({ state: "detached" })
      assert.deepEqual(sentImport().lists, [{ name: "Mine · Block sites", bucket: "BlockSites" }])
      await listRow(page, "Mine · Block sites").waitFor()
    } finally {
      await close()
    }
  })

  test("a proxied bucket inserted over a rule that went Direct leaves its Exit to pick, and Save waits on it", async () => {
    seedProfile()
    const ads = ruleList("ads", "Ads", "ads.example\n")
    const sr = splitRouteView("sr-tv", 1, { name: "Home", default: { kind: "block" }, rules: [{ id: "r1", list: "ads", exit: { kind: "direct" } }] }, [])
    daemon.set({ ruleLists: new Map([[ads.id, ads]]), splitRoutes: new Map([["sr-tv", sr]]) })
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await until(async () => (await exitOfRule(page, 1).innerText()).includes("Direct"), "the rule goes Direct")
      const add = await newListFromRule(page, 1)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(URL_)
      await picker(add).waitFor()
      await tickOnly(add, "Proxy sites")
      await add.getByRole("button", { name: "Insert 1 rule", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await until(async () => (await listOfRule(page, 1).innerText()) === "RoscomVPN · Proxy sites", "the rule takes the list")
      assert.match(await exitOfRule(page, 1).innerText(), /Select exit/, "Direct is not a proxy's Exit")
      await until(async () => (await page.evaluate(() => document.activeElement?.closest("[data-rule]")?.getAttribute("aria-label"))) === "Rule 1", "focus waits on the Exit to pick")
      await main(page).getByText("Complete rule 1 to save", { exact: true }).waitFor()
      assert.equal(await saveOfDraft(page).isDisabled(), true)
      await pickAurora(page, exitOfRule(page, 1))
      assert.equal(await saveOfDraft(page).isDisabled(), false)
      await saveOfDraft(page).click()
      await until(() => daemon.splitRoute("sr-tv").revision === 2, "the route saves")
      assert.deepEqual(daemon.splitRoute("sr-tv").rules.map((r) => [r.id, r.exit]), [["r1", AURORA]], "the rule keeps its id")
    } finally {
      await close()
    }
  })

  test("an import that no longer fits a route grown full while it was out leaves every rule there and says its lists were made", async () => {
    seedProfile()
    const many = Array.from({ length: 32 }, (_, i) => ruleList(`l${i + 1}`, `List ${i + 1}`, `l${i + 1}.example\n`))
    const rules = (n) => many.slice(0, n).map((l, i) => ({ id: `r${i + 1}`, list: l.id, exit: { kind: "block" } }))
    const sr = splitRouteView("sr-tv", 1, { name: "Home", default: { kind: "direct" }, rules: rules(31) }, [])
    daemon.set({ ruleLists: new Map(many.map((l) => [l.id, l])), splitRoutes: new Map([["sr-tv", sr]]) })
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await ruleAt(page, 31).waitFor()
      const add = await newListFromRule(page, 31)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(URL_)
      await picker(add).waitFor()
      await tickOnly(add, "Block sites", "Direct IPs")
      const held = holdWrites(page, "**/api/rule-lists/import-profile")
      await held.install()
      await add.getByRole("button", { name: "Insert 2 rules", exact: true }).click()
      daemon.changeSplitRoute("sr-tv", { rules: rules(32) })
      /* The dialog hides the page from roles, so its rules are counted by their markup. */
      await until(async () => (await main(page).locator("ol[aria-label=Rules] > li").count()) === 32, "the route grows full behind the dialog")
      await held.release()
      await add.waitFor({ state: "detached" })
      const said = toast(page, "2 lists added to Rule lists")
      await said.getByText("This split route is at its 32-rule limit, so they weren't inserted.").waitFor()
      assert.equal(await main(page).locator("ol[aria-label=Rules] > li").count(), 32, "no rule dropped")
      assert.deepEqual(await Promise.all([1, 31, 32].map((n) => listOfRule(page, n).innerText())), ["List 1", "List 31", "List 32"])
      assert.equal(await saveOfDraft(page).count(), 0, "the draft is untouched")
      assert.ok(["RoscomVPN · Block sites", "RoscomVPN · Direct IPs"].every((name) => daemon.ruleLists().some((l) => l.name === name)), "the lists are made")
    } finally {
      await close()
    }
  })

  test("an import whose answer was lost is pressed again as it was sent, under its key, and makes its lists once", async () => {
    seedProfile()
    const { page, close } = await open("rule-lists", { clock: true })
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(URL_)
      await picker(add).waitFor()
      await pickAurora(page, add.getByRole("combobox", { name: "Proxy goes to" }))
      /* Every attempt lands at the daemon and loses its answer, until the write ends with none. */
      let drop = true
      await page.route("**/api/rule-lists/import-profile", async (route) => { if (!drop) return route.continue(); await route.fetch(); await route.abort("connectionreset") })
      const create = add.getByRole("button", { name: "Create split route", exact: true })
      await create.click()
      await until(() => imports().length > 0, "the import at the daemon")
      await page.clock.fastForward(61_000)
      await add.getByText("Request timed out", { exact: true }).waitFor()
      drop = false
      const lost = imports().length
      /* The dialog hides the page from roles, so the lists it made are found by their markup. */
      await page.locator("tr").filter({ hasText: "RoscomVPN · Block sites" }).first().waitFor()
      assert.equal(await add.getByRole("textbox", { name: "Split route name" }).inputValue(), "RoscomVPN", "the name it sent, not one free of what it made")
      await create.click()
      await until(() => page.url().includes("/split-routes/"), "the split route opens")
      const [first, again] = [imports()[0], imports().at(-1)]
      assert.equal(imports().length, lost + 1, "one press, one write")
      assert.equal(again.idempotencyKey, first.idempotencyKey, "under the lost write's key")
      assert.equal(again.body, first.body, "the body it sent")
      assert.equal(daemon.ruleLists().length, 4, "4 lists, not 8")
      assert.equal(daemon.splitRoutes().length, 1)
    } finally {
      await close()
    }
  })

  test("Proxy goes to offers servers alone, and the daemon refuses Direct or Block as a proxy's Exit", async () => {
    seedProfile()
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(URL_)
      await picker(add).waitFor()
      await add.getByRole("combobox", { name: "Proxy goes to" }).click()
      const menu = opened(page)
      await menu.getByRole("option").filter({ hasText: "All Aurora" }).first().waitFor()
      for (const name of ["Direct", "Block"]) assert.equal(await menu.getByRole("option", { name, exact: true }).count(), 0, name)
      await page.keyboard.press("Escape")
    } finally {
      await close()
    }
    const post = (key, lists, proxyExit) => fetch(`${daemon.url}api/rule-lists/import-profile`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Sidegate-Csrf": "token-1", "Idempotency-Key": key },
      body: JSON.stringify({ url: URL_, refreshEverySeconds: 0, paused: false, lists, splitRoute: { name: "R", proxyExit } }),
    }).then(async (res) => [res.status, (await res.json()).reason])
    for (const kind of ["direct", "block"]) {
      assert.deepEqual(await post(`bucket-${kind}`, [{ name: "P", bucket: "ProxySites" }], { kind }), [422, "malformed"], `${kind} for a Proxy bucket`)
      assert.deepEqual(await post(`default-${kind}`, [{ name: "B", bucket: "BlockSites" }], { kind }), [422, "malformed"], `${kind} for the Proxy default`)
    }
    assert.equal(daemon.ruleLists().length, 0, "no refusal made a list")
  })

  test("a profile's file whose name escapes no UTF-8 names its lists as typed", async () => {
    const odd = "https://lists.example/%FF.json"
    seedProfile({ ...PROFILE, name: "" }, odd)
    const { page, close } = await open("rule-lists")
    const errors = []
    page.on("pageerror", (e) => errors.push(e.message))
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(odd)
      await picker(add).getByText("Found 4 lists in %FF", { exact: true }).waitFor()
      assert.equal(await add.getByRole("textbox", { name: "Name prefix" }).inputValue(), "%FF")
      assert.deepEqual(errors, [])
    } finally {
      await close()
    }
  })
})
