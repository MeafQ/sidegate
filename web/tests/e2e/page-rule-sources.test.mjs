// The page end to end against the fake daemon: rule sources, a bundle's or a profile's lists under its header, the add dialog's two
// steps, a split route made of a profile, and the split route editor's list segment and add row.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { PROFILE, pickedList, remoteRuleList, ruleList, ruleSource, ruleView, seedRules, slotView, splitRouteView } from "./fake-daemon.mjs"
import { BASE, daemon, nav, open, opened, requests, servePage, toast, until } from "./page-harness.mjs"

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

const lists = (page) => page.getByRole("table", { name: "Rule lists" })
const rows = (page) => lists(page).locator("tbody tr")
const listRow = (page, name) => rows(page).filter({ hasText: name })
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true })
const statusOf = (scope) => scope.getByRole("status").first()
const tags = (scope) => scope.getByRole("group", { name: "Tags", exact: true })
const tagBox = (scope, name) => tags(scope).getByRole("checkbox", { name: new RegExp(`^${name}\\b`) })
const sent = (method, path, n = -1) => JSON.parse(requests(method, path).at(n).body)
const main = (page) => page.locator("[data-slot=main]")
const ruleAt = (page, n) => main(page).getByRole("listitem", { name: `Rule ${n}`, exact: true })
const listOfRule = (page, n) => ruleAt(page, n).getByRole("combobox", { name: `Rule list of rule ${n}` })
/** A bundle's or a profile's fold, by its name. */
const fold = (page, name) => lists(page).getByRole("button", { name: new RegExp(`^${name.replaceAll(".", "\\.")}`) })
/** A bundle's or a profile's header row, by its name. */
const groupRow = (page, name) => rows(page).filter({ has: page.locator("button[data-fold]", { hasText: name }) })
/** A row's ground once the pointer is off it and its hover has faded. */
const ground = (row) => row.evaluate((el) => getComputedStyle(el).backgroundColor)
const rested = async (page, row, want, what) => {
  await page.mouse.move(0, 0)
  await until(async () => (await ground(row)) === (await want()), what)
}
const unfold = async (page, ...names) => {
  for (const name of names) {
    await fold(page, name).click()
    await until(async () => (await fold(page, name).getAttribute("aria-expanded")) === "true", `${name} unfolded`)
  }
}
/** The profile a new split route opened of, by its address: undefined off a new split route's page. */
const fromProfileOf = (page) => {
  const at = new URL(page.url())
  return at.pathname === `${BASE}split-route/new` ? at.searchParams.get("fromProfile") : undefined
}
const openAdd = async (page) => {
  await page.getByRole("button", { name: "Add rule list" }).first().click()
  return dialog(page, "Add rule list")
}
const left = (locator) => locator.evaluate((el) => Math.round(el.getBoundingClientRect().left))
const exitOfRule = (page, n) => ruleAt(page, n).getByRole("combobox", { name: `Exit of rule ${n}` })
const optionValues = (menu) => menu.locator("[cmdk-item]").evaluateAll((items) => items.map((i) => i.dataset.value))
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

describe("Rule lists, grouped by their source", () => {
  test("a bundle and a profile are each a header on a plain row's ground that folds its lists, folded at first, by name, a profile's lists short and without Delete, and a search unfolds a list's header", async () => {
    seed(US, bundle(), profile())
    const { page, close } = await open("rule-lists")
    try {
      await listRow(page, "US streaming").waitFor()
      assert.deepEqual(await rows(page).evaluateAll((trs) => trs.map((tr) => tr.dataset.entry)), ["bundle", "profile", "list"], "folded at first")
      assert.equal(await fold(page, "RoscomVPN").getAttribute("aria-expanded"), "false")
      const header = groupRow(page, "RoscomVPN")
      const cells = (row) => row.locator("td").evaluateAll((tds) => tds.map((td) => td.innerText.trim()))
      const [, total, , usedBy] = await cells(header)
      assert.deepEqual([total.split("\n")[0], usedBy], ["38.9k", "—"], "its lists' entries together, and the split routes they are in")
      await unfold(page, "geosite.dat", "RoscomVPN")
      const entries = await rows(page).evaluateAll((trs) => trs.map((tr) => [tr.dataset.entry, tr.querySelector("td")?.innerText.split("\n")[0]]))
      assert.deepEqual(entries, [["bundle", "geosite.dat"], ["child", "Streaming"], ["profile", "RoscomVPN"], ["child", "Block sites"], ["child", "Proxy sites"], ["child", "Direct IPs"], ["list", "US streaming"]])
      const plain = () => ground(listRow(page, "US streaming"))
      await rested(page, header, plain, "an unfolded header on a plain row's ground")
      await rested(page, groupRow(page, "geosite.dat"), plain, "a bundle's header too")
      assert.match(await listRow(page, "Block sites").getAttribute("class"), /(^|\s)bg-muted\/30(\s|$)/, "an unfolded list is recessed")
      assert.notEqual(await ground(listRow(page, "Block sites")), await plain(), "its ground its own")
      const named = (row) => row.locator("td").first().evaluate((td) => td.textContent)
      assert.equal(await fold(page, "RoscomVPN").getByText("3 lists", { exact: true }).count(), 1, "its count of lists beside its name, in its fold")
      assert.equal(await fold(page, "geosite.dat").getByText("1 list", { exact: true }).count(), 1)
      assert.match(await named(header), /Profile · lists\.example\/roscomvpn\.json/, "its address whole, its two parts with no space between")
      assert.match(await named(groupRow(page, "geosite.dat")), /Bundle · cdn\.example\/v2fly\/geosite\.dat/)
      assert.match(await named(header), /· 1 new/, "a profile's new list is news on its header")
      await listRow(page, "Proxy sites").getByText("New", { exact: true }).waitFor()
      assert.equal(await page.getByRole("button", { name: "Delete Proxy sites" }).count(), 0, "a profile's list goes only as its bucket does")
      await page.getByRole("button", { name: "Delete Streaming" }).waitFor()
      await listRow(page, "Proxy sites").getByRole("button", { name: "Proxy sites", exact: true }).click()
      await dialog(page, "Edit rule list").getByRole("button", { name: "Cancel" }).click()
      await dialog(page, "Edit rule list").waitFor({ state: "detached" })
      await header.getByRole("button", { name: "Create split route" }).click()
      await until(() => fromProfileOf(page) === "roscom", "a new split route of the profile opens")
      await until(async () => (await main(page).getByRole("listitem").filter({ has: page.locator("[data-field=list]") }).count()) === 3, "a rule of each of its lists")
      await main(page).getByRole("button", { name: "Cancel", exact: true }).click()
      await until(() => new URL(page.url()).pathname === `${BASE}rule-lists`, "Cancel goes back")
      await unfold(page, "geosite.dat", "RoscomVPN")
      await groupRow(page, "geosite.dat").getByRole("button", { name: "Add list" }).waitFor()
      const edits = await Promise.all(["Edit RoscomVPN", "Edit Proxy sites", "Edit US streaming", "Edit geosite.dat"].map((name) => left(page.getByRole("button", { name, exact: true }))))
      assert.equal(new Set(edits).size, 1, `every Edit lines up: ${edits}`)
      const deletes = await Promise.all(["Delete RoscomVPN", "Delete Streaming", "Delete US streaming"].map((name) => left(page.getByRole("button", { name, exact: true }))))
      assert.equal(new Set(deletes).size, 1, `every Delete lines up: ${deletes}`)
      await fold(page, "RoscomVPN").click()
      await page.getByRole("textbox", { name: "Search" }).fill("proxy")
      await until(async () => (await rows(page).count()) === 2, "the list found and its header, unfolded")
      assert.deepEqual(await rows(page).evaluateAll((trs) => trs.map((tr) => tr.dataset.entry)), ["profile", "child"])
      assert.equal(await fold(page, "RoscomVPN").getAttribute("aria-disabled"), "true", "its fold waits for the search to clear")
      await fold(page, "RoscomVPN").click({ force: true })
      assert.equal(await rows(page).count(), 2, "a search holds what it found open")
      await page.getByRole("textbox", { name: "Search" }).fill("cdn.example")
      await until(async () => (await rows(page).count()) === 2, "a source found by its address keeps its lists")
      await page.getByRole("textbox", { name: "Search" }).fill("")
      await until(async () => (await rows(page).count()) === 4, "the fold each had comes back as the search clears")
      assert.deepEqual(await rows(page).evaluateAll((trs) => trs.map((tr) => tr.dataset.entry)), ["bundle", "child", "profile", "list"])
    } finally {
      await close()
    }
  })

  test("a row's Refresh, Edit and Delete are 28px, its Used by links keep their underline, Add list and Create split route are in full ink, and on a phone Used by stands under a name", async () => {
    seed(US, bundle(), profile(), COMMUNITY)
    seedSplit([ruleView("r1", "us", { kind: "block" }), ruleView("r2", "streaming", { kind: "direct" }), ruleView("r3", "p-block", { kind: "block" }), ruleView("r4", "community", { kind: "block" })])
    daemon.fetchedSource("community", { failureCode: "timeout" })
    const { page, close } = await open("rule-lists", { width: 1280 })
    try {
      await listRow(page, "Community").getByRole("button", { name: "Refresh failing: Timeout" }).waitFor()
      await unfold(page, "geosite.dat", "RoscomVPN")
      const size = (locator) => locator.evaluate((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })
      for (const name of ["Refresh Community", "Edit Community", "Delete Community", "Refresh geosite.dat", "Edit Streaming", "Delete Streaming", "Edit Block sites"]) {
        assert.deepEqual(await size(page.getByRole("button", { name, exact: true })), [28, 28], `${name} is 28px`)
      }
      for (const name of ["Add list", "Create split route"]) {
        const lead = lists(page).getByRole("button", { name })
        assert.equal(await lead.getAttribute("data-variant"), "outline", `${name} is an outline button`)
        const [ink, foreground] = await lead.evaluate((el) => [getComputedStyle(el).color, getComputedStyle(document.body).color])
        assert.equal(ink, foreground, `${name} is in full ink, never the grey of a disabled Save`)
      }
      /* A single-digit count is a 28px press too. */
      assert.deepEqual(await size(listRow(page, "US streaming").getByRole("button", { name: /^2\b/ })), [28, 28], "Entries of 2 is 28px")
      /* Create split route stands on the profile's name line, so its address under it is whole. */
      const address = groupRow(page, "RoscomVPN").locator(`[title="${PROFILE_URL}"]`)
      assert.equal(await address.textContent(), "lists.example/roscomvpn.json")
      assert.deepEqual(await address.locator("span").first().evaluate((el) => [el.scrollWidth <= el.clientWidth, el.clientWidth > 0]), [true, true], "the address's host is not cut")
      /* The cut that keeps a long name to its cell hides what is past its box, so the underline has room inside it. */
      const underline = (link) => link.locator("span").evaluate((el) => { const s = getComputedStyle(el); return [s.overflow, s.textDecorationLine, s.textUnderlineOffset, s.paddingBottom] })
      const used = lists(page).getByRole("link", { name: "Home" })
      assert.deepEqual(await underline(used.first()), ["hidden", "underline", "2px", "2px"], "an underline its cut leaves whole")
      await page.setViewportSize({ width: 360, height: 900 })
      await page.getByRole("button", { name: "More for Community" }).waitFor()
      const presses = await lists(page).locator("tbody").evaluate((body) => [...body.querySelectorAll("button, a")].flatMap((el) => {
        const r = el.getBoundingClientRect()
        return r.width > 0 ? [[el.getAttribute("aria-label") ?? el.textContent.trim(), Math.round(r.width), Math.round(r.height)]] : []
      }))
      assert.ok(presses.some(([name]) => name === "Home"), "Used by is under a name on a phone")
      await page.getByRole("button", { name: "More for Community" }).click()
      await page.getByRole("menuitem", { name: "Edit" }).click()
      await dialog(page, "Edit rule list").getByRole("button", { name: /^Format & limits/ }).waitFor()
    } finally {
      await close()
    }
  })

  test("at 360 px a row's Updated or Refresh failing and its Used by links, wrapped, are presses none of which overlaps another, and a tap on a wrapped link opens its own split route", async () => {
    const BROKEN = remoteRuleList("broken", "Broken", { entries: 900 })
    seed(COMMUNITY, BROKEN)
    const names = ["Living room television", "Office upstairs", "Guest network wifi"]
    daemon.set({ splitRoutes: new Map(names.map((name, i) => [`sr-${i}`, splitRouteView(`sr-${i}`, 1, { name, default: { kind: "direct" }, rules: [
      { id: `c${i}`, list: "community", exit: { kind: "block" } }, { id: `b${i}`, list: "broken", exit: { kind: "block" } },
    ] }, [])])) })
    daemon.fetchedSource("broken", { failureCode: "timeout" })
    const { page, close } = await open("rule-lists", { width: 360, height: 800, touch: true })
    try {
      await listRow(page, "Broken").getByRole("button", { name: "Refresh failing: Timeout" }).waitFor()
      for (const [name, lead] of [["Community", /^1h ago|ago\b/], ["Broken", /^Refresh failing/]]) {
        const cell = listRow(page, name).locator("td").first()
        const presses = await cell.evaluate((td) => [...td.querySelectorAll("button, a")].flatMap((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 0 ? [{ name: el.getAttribute("aria-label") ?? el.textContent.trim(), top: r.top, bottom: r.bottom, left: r.left, right: r.right }] : []
        }))
        assert.ok(presses.some((p) => lead.test(p.name)), `${name}: its fact is a press: ${JSON.stringify(presses.map((p) => p.name))}`)
        const links = presses.filter((p) => names.includes(p.name))
        assert.equal(links.length, 3, `${name}: Used by links each split route`)
        assert.ok(new Set(links.map((l) => Math.round(l.top))).size > 1, `${name}: the links wrap`)
        const overlaps = presses.flatMap((a, i) => presses.slice(i + 1).flatMap((b) => {
          const [x, y] = [Math.min(a.right, b.right) - Math.max(a.left, b.left), Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)]
          return x > 0 && y > 0 ? [`${a.name} × ${b.name}: ${Math.round(y)}px`] : []
        }))
        assert.deepEqual(overlaps, [], `${name}: no press overlaps another`)
      }
      const cell = listRow(page, "Community").locator("td").first()
      const first = cell.getByRole("link", { name: names[0] })
      const wrapped = []
      for (const n of names) if ((await cell.getByRole("link", { name: n }).boundingBox()).y > (await first.boundingBox()).y) wrapped.push(n)
      const target = wrapped[0]
      const box = await cell.getByRole("link", { name: target }).boundingBox()
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      const id = `sr-${names.indexOf(target)}`
      await until(() => new URL(page.url()).pathname === `${BASE}split-routes/${id}`, `the tap opens ${target}: ${page.url()}`)
    } finally {
      await close()
    }
  })

  test("a list's New is a 20px pill as every status badge is, and Updated's dots run on under the g of ago as Entries' do", async () => {
    seed(profile(), COMMUNITY)
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("rule-lists", { width: 1280, theme })
      try {
        await unfold(page, "RoscomVPN")
        const fresh = listRow(page, "Proxy sites").getByText("New", { exact: true })
        assert.deepEqual(await fresh.evaluate((el) => {
          const r = el.getBoundingClientRect()
          return [Math.round(r.height), getComputedStyle(el).fontSize, parseFloat(getComputedStyle(el).borderTopLeftRadius) >= r.height / 2]
        }), [20, "10px", true], `${theme}: New is 20px tall, 10px words, a pill`)
        const cue = (el) => { const s = getComputedStyle(el); return [s.textDecorationLine, s.textDecorationStyle, s.textDecorationColor, s.textDecorationSkipInk] }
        const updated = await listRow(page, "Community").getByRole("button", { name: /ago\b/ }).last().evaluate(cue)
        const entries = await listRow(page, "Community").getByRole("button", { name: /^1\.5k/ }).evaluate(cue)
        assert.deepEqual(updated.slice(0, 3), entries.slice(0, 3), `${theme}: Updated is dotted as Entries is`)
        assert.equal(updated[3], "none", `${theme}: its dots don't break round the g of ago`)
      } finally {
        await close()
      }
    }
  })

  test("a failing source's row is amber in a scan, its words reading 5:1 on it in either theme, and a header that fails is too", async () => {
    for (const theme of ["light", "dark"]) {
      daemon.reset()
      seed(US, profile(), COMMUNITY)
      daemon.fetchedSource("community", { failureCode: "timeout" })
      const { page, close } = await open("rule-lists", { theme, width: 1280 })
      try {
        const failing = listRow(page, "Community")
        await failing.getByRole("button", { name: "Refresh failing: Timeout" }).waitFor()
        assert.match(await failing.getAttribute("class"), /bg-amber-500\/\[0\.11\].*dark:bg-warning\/\[0\.10\]/, `${theme}: the failing row is tinted`)
        assert.doesNotMatch(await listRow(page, "US streaming").getAttribute("class"), /bg-warning|bg-amber/, `${theme}: a fine row is not`)
        assert.notEqual(await ground(failing), await ground(listRow(page, "US streaming")), `${theme}: its ground is its own`)
        const ratios = await failing.evaluate(wordsContrast)
        assert.ok(ratios.length >= 4, `${theme}: its words are read: ${JSON.stringify(ratios)}`)
        assert.deepEqual(ratios.filter(([, r]) => r < 5), [], `${theme}: every word of the failing row reads 5:1: ${JSON.stringify(ratios)}`)
      } finally {
        await close()
      }
    }
    for (const theme of ["light", "dark"]) {
      daemon.reset()
      seed(profile())
      daemon.fetchedSource("roscom", { failureCode: "timeout" })
      const { page, close } = await open("rule-lists", { theme, width: 1280 })
      try {
        const header = groupRow(page, "RoscomVPN")
        await header.getByRole("button", { name: /^Refresh failing/ }).waitFor()
        assert.match(await header.getAttribute("class"), /bg-amber-500\/\[0\.11\]/, `${theme}: a failing profile's header is amber`)
        assert.doesNotMatch(await header.getAttribute("class"), /(^|\s)bg-muted/, `${theme}: and on no muted ground`)
        await page.mouse.move(0, 0)
        await page.waitForTimeout(200)
        const folded = await ground(header)
        await unfold(page, "RoscomVPN")
        await rested(page, header, async () => folded, `${theme}: unfolded, its amber the same`)
        const ratios = await header.evaluate(wordsContrast)
        assert.deepEqual(ratios.filter(([, r]) => r < 5), [], `${theme}: every word of the failing header reads 5:1: ${JSON.stringify(ratios)}`)
      } finally {
        await close()
      }
    }
  })

  test("Enter on a row's Refresh keeps the keys on it while it spins, a second Enter asks nothing, and the pointer finds nothing to press on it", async () => {
    seed(COMMUNITY)
    const { page, close } = await open("rule-lists", { width: 1280 })
    try {
      const refresh = page.getByRole("button", { name: "Refresh Community", exact: true })
      await refresh.focus()
      await page.keyboard.press("Enter")
      await until(async () => (await refresh.getAttribute("aria-busy")) === "true", "it spins")
      const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName)
      assert.equal(await focused(), "Refresh Community", "the keys stay on it")
      assert.equal(await refresh.getAttribute("aria-disabled"), "true")
      await until(() => requests("POST", "api/rule-sources/community/refresh").length === 1, "the refresh is asked for")
      await page.keyboard.press("Enter")
      await refresh.hover()
      assert.deepEqual(await refresh.evaluate((el) => [getComputedStyle(el).cursor, getComputedStyle(el).backgroundColor]), ["default", "rgba(0, 0, 0, 0)"], "no press under the pointer")
      assert.equal(requests("POST", "api/rule-sources/community/refresh").length, 1, "a second Enter asks nothing")
      daemon.fetchedSource("community", {})
      await until(async () => (await refresh.getAttribute("aria-busy")) === null, "it stops once the daemon has checked")
      assert.equal(await focused(), "Refresh Community", "the keys still on it")
    } finally {
      await close()
    }
  })

  test("a Space pressed on a row's Refresh while it spins and let go once it stops asks nothing, nor does an Enter held through it", async () => {
    seed(COMMUNITY)
    const { page, close } = await open("rule-lists", { width: 1280 })
    try {
      const refresh = page.getByRole("button", { name: "Refresh Community", exact: true })
      const asked = () => requests("POST", "api/rule-sources/community/refresh").length
      const spins = () => until(async () => (await refresh.getAttribute("aria-busy")) === "true", "it spins")
      const stops = () => until(async () => (await refresh.getAttribute("aria-busy")) === null, "it stops once the daemon has checked")
      await refresh.focus()
      await page.keyboard.press("Enter")
      await spins()
      await until(() => asked() === 1, "the refresh is asked for")
      await page.keyboard.down(" ")
      daemon.fetchedSource("community", {})
      await stops()
      await page.keyboard.up(" ")
      await page.waitForTimeout(200)
      assert.equal(asked(), 1, "the Space pressed while it spun asks nothing")
      /* Playwright sends every down of a key already down as a repeat. */
      await page.keyboard.down("Enter")
      await spins()
      await until(() => asked() === 2, "a fresh Enter asks")
      for (const stop = Date.now() + 300; Date.now() < stop;) { await page.keyboard.down("Enter"); await page.waitForTimeout(30) }
      daemon.fetchedSource("community", {})
      await stops()
      for (const stop = Date.now() + 300; Date.now() < stop;) { await page.keyboard.down("Enter"); await page.waitForTimeout(30) }
      await page.keyboard.up("Enter")
      await page.waitForTimeout(200)
      assert.equal(asked(), 2, "the Enter held on through it asks nothing more")
    } finally {
      await close()
    }
  })

  test("a source's name stands at a plain row's edge, its address under it, and an unfolded list's name indented under it", async () => {
    seed(US, bundle(), profile())
    for (const width of [1280, 360]) {
      const { page, close } = await open("rule-lists", { width })
      try {
        await unfold(page, "geosite.dat", "RoscomVPN")
        const header = groupRow(page, "RoscomVPN")
        const at = (el) => el.evaluate((n) => n.getBoundingClientRect().left - n.closest("table").getBoundingClientRect().left)
        const name = await at(header.locator('button[data-fold] [title="RoscomVPN"]'))
        const plain = await at(listRow(page, "US streaming").locator('[title="US streaming"]'))
        assert.ok(Math.abs(name - plain) <= 1, `${width} px: RoscomVPN at ${name}px, US streaming at ${plain}px`)
        assert.ok((await at(fold(page, "RoscomVPN"))) >= 8, `${width} px: the fold's focus ring inside the table`)
        const bundleName = await at(groupRow(page, "geosite.dat").locator('button[data-fold] [title="geosite.dat"]'))
        assert.ok(Math.abs(bundleName - plain) <= 1, `${width} px: geosite.dat at ${bundleName}px`)
        const child = await at(listRow(page, "Block sites").getByRole("button", { name: "Block sites", exact: true }))
        assert.ok(child - name >= 12, `${width} px: Block sites at ${child}px, indented under RoscomVPN at ${name}px`)
        const address = await at(header.getByText(/^Profile ·\s?$/))
        assert.ok(Math.abs(address - name) < 1, `${width} px: its address at ${address}px under its name`)
        assert.equal(await listRow(page, "Block sites").locator("td").first().evaluate((td) => td.querySelectorAll(".absolute").length), 0, "no rail or branch to it")
      } finally {
        await close()
      }
    }
  })

  test("on a phone a profile's list is edited by its name, with no menu, and a bundle's list keeps its menu for Edit and Delete", async () => {
    seed(bundle(), profile())
    const { page, close } = await open("rule-lists", { width: 360, height: 800 })
    try {
      await unfold(page, "geosite.dat", "RoscomVPN")
      for (const name of ["Block sites", "Proxy sites", "Direct IPs"]) {
        assert.equal(await listRow(page, name).getByRole("button", { name: `More for ${name}` }).count(), 0, `${name} has no menu`)
        const [w, h] = await listRow(page, name).getByRole("button", { name, exact: true }).evaluate((el) => [el.offsetWidth, el.offsetHeight])
        assert.ok(w > 0 && h >= 28, `${name}'s name is a 28px press, ${w}×${h}`)
      }
      await listRow(page, "Block sites").getByRole("button", { name: "Block sites", exact: true }).click()
      await dialog(page, "Edit rule list").waitFor()
      await page.keyboard.press("Escape")
      await dialog(page, "Edit rule list").waitFor({ state: "detached" })
      await listRow(page, "Streaming").getByRole("button", { name: "More for Streaming" }).click()
      assert.deepEqual(await page.getByRole("menuitem").allInnerTexts(), ["Edit", "Delete"], "a bundle's list keeps Edit and Delete")
    } finally {
      await close()
    }
  })

  test("on a phone a profile's Create split route is a button under its name, one press, and only one of it shows at any width", async () => {
    seed(bundle(), profile())
    const { page, close } = await open("rule-lists", { width: 360 })
    try {
      const header = groupRow(page, "RoscomVPN")
      const make = header.getByRole("button", { name: "Create split route" })
      await make.waitFor()
      assert.equal(await make.count(), 1, "one Create split route on a phone")
      const [w, h] = await make.evaluate((el) => { const r = el.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })
      assert.ok(w >= 40 && h >= 24, `a stock small button: ${w}×${h}`)
      assert.equal(await make.getAttribute("data-variant"), "outline")
      const under = await Promise.all([make, header.getByText(/^Profile ·\s?$/)].map((el) => el.evaluate((n) => n.getBoundingClientRect().top)))
      assert.ok(under[0] > under[1], "under the profile's address")
      assert.equal(await groupRow(page, "geosite.dat").getByRole("button", { name: "Create split route" }).count(), 0, "a bundle makes none")
      await page.getByRole("button", { name: "More for RoscomVPN" }).click()
      assert.equal(await page.getByRole("menuitem", { name: "Create split route" }).count(), 0, "its menu leaves it to the button")
      await page.keyboard.press("Escape")
      await page.setViewportSize({ width: 1280, height: 900 })
      await until(async () => (await make.count()) === 1 && (await make.getAttribute("data-variant")) === "outline" && (await make.getAttribute("data-size")) === "default", "wider, the row's own is the only one")
      await page.setViewportSize({ width: 360, height: 900 })
      await until(async () => (await make.getAttribute("data-size")) === "sm", "narrow again, the phone's")
      await make.click()
      await until(() => fromProfileOf(page) === "roscom", "one press opens a new split route of the profile")
    } finally {
      await close()
    }
  })

  test("a .dat URL is a bundle: Next picks its tags in a second step, the list named of them, and Add list makes the source and its first list", async () => {
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(GEO_URL)
      await statusOf(add).filter({ hasText: "Bundle · 4 tags" }).waitFor()
      assert.deepEqual(sent("POST", "api/rule-sources/inspect"), { url: GEO_URL })
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "geosite.dat", "named of its file")
      await add.getByRole("button", { name: "Next", exact: true }).click()
      await add.getByText("2 of 2 · Pick tags", { exact: true }).waitFor()
      const press = add.getByRole("button", { name: "Add list", exact: true })
      assert.equal(await press.isDisabled(), true, "a bundle's list needs a tag")
      await tagBox(add, "youtube").click()
      assert.equal(await add.getByRole("textbox", { name: "List name" }).inputValue(), "Youtube", "a List name no one typed follows the tags")
      await add.getByRole("button", { name: "Back", exact: true }).click()
      assert.equal(await add.getByRole("textbox", { name: "URL or entries" }).inputValue(), GEO_URL, "Back keeps what was typed")
      await add.getByRole("button", { name: "Next", exact: true }).click()
      await tagBox(add, "netflix").click()
      assert.equal(await add.getByRole("textbox", { name: "List name" }).inputValue(), "Youtube +1")
      await press.click()
      await add.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-sources"), { name: "geosite.dat", url: GEO_URL, refreshEverySeconds: 21_600, paused: false, initial: { kind: "bundle", listName: "Youtube +1", tags: ["netflix", "youtube"] } })
      await groupRow(page, "geosite.dat").waitFor()
      await unfold(page, "geosite.dat")
      await listRow(page, "Youtube +1").getByText("netflix, youtube", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("a bundle's Add list reads it by its id, and a URL added already offers another list of a bundle, or says so of one list", async () => {
    seed(bundle(), COMMUNITY)
    const { page, close } = await open("rule-lists")
    try {
      await groupRow(page, "geosite.dat").getByRole("button", { name: "Add list" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByText("Pick tags of geosite.dat", { exact: true }).waitFor()
      await tagBox(add, "google").click()
      assert.deepEqual(sent("POST", "api/rule-sources/inspect"), { sourceId: "geo" }, "its URL never reaches the page")
      assert.equal(await add.getByRole("button", { name: "Back" }).count(), 0, "nothing comes before it")
      await add.getByRole("button", { name: "Add list", exact: true }).click()
      await add.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-lists"), { name: "Google", origin: { kind: "from", sourceId: "geo", pick: { kind: "tags", tags: ["google"] } } })
      await groupRow(page, "geosite.dat").filter({ hasText: "2 lists" }).waitFor()

      const again = await openAdd(page)
      await again.getByRole("textbox", { name: "URL or entries" }).fill(GEO_URL)
      await again.getByText("Already added as geosite.dat", { exact: true }).waitFor()
      await again.getByRole("button", { name: "Add another list", exact: true }).click()
      await again.getByText("2 of 2 · Pick tags", { exact: true }).waitFor()
      await tagBox(again, "netflix").waitFor()
      assert.deepEqual(sent("POST", "api/rule-sources/inspect"), { sourceId: "geo" })
      await again.getByRole("button", { name: "Cancel" }).click()
      await page.getByRole("alertdialog", { name: "Discard changes?" }).getByRole("button", { name: "Discard" }).click()
      await again.waitFor({ state: "detached" })

      const single = await openAdd(page)
      await single.getByRole("textbox", { name: "URL or entries" }).fill("https://lists.example/community")
      await single.getByText("Already added as Community", { exact: true }).waitFor()
      assert.equal(await single.getByRole("button", { name: "Add", exact: true }).isDisabled(), true, "one list is added once")
    } finally {
      await close()
    }
  })

  test("a bundle list its bundle lacks a tag of says so, on its header too, and its edit takes the tag off in one press", async () => {
    seed(bundle({ ...STREAMING, state: { ...STREAMING.state, failureCode: "missing_tag", missingTags: ["youtube"] } }))
    const { page, close } = await open("rule-lists")
    try {
      await unfold(page, "geosite.dat")
      const row = listRow(page, "Streaming")
      await row.getByText(/^Missing tag: youtube$/).waitFor()
      assert.match(await row.innerText(), /· cached /)
      assert.match(await groupRow(page, "geosite.dat").innerText(), /Missing tag: youtube/, "its header rolls it up")
      await page.getByRole("button", { name: "Edit Streaming" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByText(/^Tag youtube is no longer in geosite\.dat\. Still matching the .+ snapshot\.$/).waitFor()
      assert.equal(await edit.locator("li[data-missing]").innerText(), "youtube", "the missing tag is marked")
      await edit.getByText(/^From geosite\.dat · Updated/).waitFor()
      await edit.getByRole("button", { name: "Remove missing tag", exact: true }).click()
      await edit.getByRole("button", { name: "Save", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-lists/streaming"), { name: "Streaming", origin: { kind: "from", sourceId: "geo", pick: { kind: "tags", tags: ["netflix"] } } })
    } finally {
      await close()
    }
  })

  test("a profile's list it no longer holds says so, and its edit links the split route to remove it from", async () => {
    seed(profile({ ...BLOCK, state: { ...BLOCK.state, removedUpstream: true } }, PROXY))
    seedSplit([ruleView("r1", "p-block", { kind: "block" })])
    const { page, close } = await open("rule-lists")
    try {
      await unfold(page, "RoscomVPN")
      await listRow(page, "Block sites").getByText("Removed upstream", { exact: true }).waitFor()
      await page.getByRole("button", { name: "Edit Block sites" }).click()
      const edit = dialog(page, "Edit rule list")
      await edit.getByText(/^RoscomVPN no longer has this list\. Still matching the .+ snapshot\. Remove it from Home to delete it\.$/).waitFor()
      await edit.getByText("From RoscomVPN · Block sites · Updated 1h ago", { exact: true }).waitFor()
      await edit.getByRole("link", { name: "Home", exact: true }).click()
      await until(() => new URL(page.url()).pathname === `${BASE}split-routes/sr-tv`, "the link opens the split route")
    } finally {
      await close()
    }
  })

  test("the last list of a bundle takes the bundle with it, and its delete says so and names the bundle's revision", async () => {
    seed(bundle())
    const { page, close } = await open("rule-lists")
    try {
      await unfold(page, "geosite.dat")
      await page.getByRole("button", { name: "Delete Streaming" }).click()
      const doomed = page.getByRole("alertdialog", { name: "Delete Streaming?" })
      await doomed.getByText("This is the last list of geosite.dat, so the bundle is deleted with it.", { exact: true }).waitFor()
      await doomed.getByRole("button", { name: "Delete", exact: true }).click()
      await doomed.waitFor({ state: "detached" })
      const [gone] = daemon.log().filter((r) => r.method === "DELETE" && r.path === `${BASE}api/rule-lists/streaming`)
      assert.deepEqual([gone.search, gone.status], ["?sourceRevision=1", 200])
      await page.getByText("No rule lists", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })
})

describe("Add rule list and Edit, as they name and check what is typed", () => {
  test("a URL on a VPN subscription's host is named by its host, never by its path, which may be the subscription's token", async () => {
    seedAuroraHost()
    daemon.set({ listProfiles: new Map([["https://aurora.example/profile-token", { ...PROFILE, name: "" }]]) })
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      const text = add.getByRole("textbox", { name: "URL or entries" })
      const name = add.getByRole("textbox", { name: "Name" })
      await text.fill("https://aurora.example/private-path-token")
      await statusOf(add).filter({ hasText: "Single list" }).waitFor()
      assert.equal(await name.inputValue(), "aurora.example")
      await text.fill("https://aurora.example/profile-token")
      await statusOf(add).filter({ hasText: "Profile · Unnamed" }).waitFor()
      assert.equal(await name.inputValue(), "aurora.example", "a profile with no name of its own")
      await text.fill("https://aurora.example/sub/geosite.dat")
      await statusOf(add).filter({ hasText: "Bundle · 4 tags" }).waitFor()
      assert.equal(await name.inputValue(), "aurora.example", "a bundle")
      await text.fill("https://lists.example/private-path-token")
      await statusOf(add).filter({ hasText: "Single list" }).waitFor()
      assert.equal(await name.inputValue(), "private-path-token", "another host's file names it")
    } finally {
      await close()
    }
  })

  test("a bundle's Name is needed before Next", async () => {
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(GEO_URL)
      await statusOf(add).filter({ hasText: "Bundle · 4 tags" }).waitFor()
      const next = add.getByRole("button", { name: "Next", exact: true })
      assert.equal(await next.isEnabled(), true)
      await add.getByRole("textbox", { name: "Name" }).fill("")
      await add.getByText("Required", { exact: true }).waitFor()
      assert.equal(await next.isDisabled(), true, "a blank Name goes no further")
      await add.getByRole("textbox", { name: "Name" }).fill("Geo")
      assert.equal(await next.isEnabled(), true)
      await next.click()
      await add.getByText("2 of 2 · Pick tags", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("a URL shown whole is needed: cleared, it says so and Save waits", async () => {
    seed(COMMUNITY)
    const { page, close } = await open("rule-lists")
    try {
      await page.getByRole("button", { name: "Edit Community" }).click()
      const edit = dialog(page, "Edit rule list")
      const url = edit.getByLabel("URL", { exact: true })
      assert.equal(await url.inputValue(), "https://lists.example/community")
      const save = edit.getByRole("button", { name: "Save", exact: true })
      await url.fill("")
      await edit.getByText("Required", { exact: true }).waitFor()
      assert.equal(await url.getAttribute("aria-invalid"), "true")
      assert.equal(await save.isDisabled(), true, "an empty URL is no Save")
      await edit.getByRole("textbox", { name: "Name" }).fill("Community 2")
      assert.equal(await save.isDisabled(), true, "nor with another edit beside it")
      await url.fill("https://lists.example/community-2")
      assert.equal(await save.isEnabled(), true)
      assert.equal(requests("PUT", "api/rule-sources/community").length, 0, "nothing sent")
    } finally {
      await close()
    }
  })

  test("a dirty edit's Keep editing goes back to the field, Keep editing first at either width, and Discard back to the Edit it opened from", async () => {
    seed(US)
    for (const width of [1280, 360]) {
      const { page, close } = await open("rule-lists", { width })
      const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.id ?? document.activeElement?.tagName)
      try {
        const opener = width === 360 ? page.getByRole("button", { name: "More for US streaming" }) : page.getByRole("button", { name: "Edit US streaming" })
        await opener.click()
        if (width === 360) await page.getByRole("menuitem", { name: "Edit" }).click()
        const edit = dialog(page, "Edit rule list")
        const name = edit.getByRole("textbox", { name: "Name" })
        await name.fill("US streaming 2")
        await page.keyboard.press("Escape")
        const ask = page.getByRole("alertdialog")
        await ask.waitFor()
        const tops = await ask.getByRole("button").evaluateAll((bs) => bs.map((b) => [b.textContent, b.getBoundingClientRect().top, b.getBoundingClientRect().left]))
        assert.equal(tops[0][0], "Keep editing")
        assert.ok(tops[0][1] < tops[1][1] || (tops[0][1] === tops[1][1] && tops[0][2] < tops[1][2]), `Keep editing before Discard at ${width}`)
        await ask.getByRole("button", { name: "Keep editing" }).click()
        await until(async () => (await name.evaluate((el) => el === document.activeElement)), `the field focused again at ${width}`)
        await page.keyboard.press("Escape")
        await ask.getByRole("button", { name: "Discard", exact: true }).click()
        await until(async () => (await opener.evaluate((el) => el === document.activeElement)), `${await focused()} focused, not what it opened from, at ${width}`)
      } finally {
        await close()
      }
    }
  })
})

describe("a routing profile", () => {
  test("a happ:// or incy:// deeplink is refused as it is typed, with nothing sent", async () => {
    const { page, close } = await open("rule-lists")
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

  test("added over Rule lists, it makes a list of each bucket and offers its split route, a new one of its rules in its order, Block and Direct taken, one Exit for its proxies", async () => {
    daemon.set({ listProfiles: new Map([[PROFILE_URL, PROFILE]]) })
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(PROFILE_URL)
      await statusOf(add).filter({ hasText: "Profile · RoscomVPN · 4 lists" }).waitFor()
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "RoscomVPN", "named as the profile names itself")
      await add.getByRole("button", { name: "Add 4 lists", exact: true }).click()
      await add.waitFor({ state: "detached" })
      assert.deepEqual(sent("PUT", "api/rule-sources"), { name: "RoscomVPN", url: PROFILE_URL, refreshEverySeconds: 21_600, paused: false, initial: { kind: "profile" } })
      await toast(page, "RoscomVPN added · 4 lists").getByRole("button", { name: "Create split route" }).click()
      await until(() => typeof fromProfileOf(page) === "string", "a new split route of the profile opens")
      await main(page).getByRole("textbox", { name: "Name of RoscomVPN" }).waitFor()
      const names = await Promise.all([1, 2, 3, 4].map((n) => listOfRule(page, n).innerText()))
      assert.deepEqual(names, ["RoscomVPN · Block sites", "RoscomVPN · Proxy sites", "RoscomVPN · Direct sites", "RoscomVPN · Direct IPs"])
      const exits = await Promise.all([1, 2, 3, 4].map((n) => exitOfRule(page, n).innerText()))
      assert.deepEqual(exits, ["Block", "Select exit", "Direct", "Direct"])
      const fallback = main(page).getByRole("combobox", { name: "Default exit" })
      assert.equal(await fallback.innerText(), "Select exit", "its default proxies, so its Exit is the owner's to pick")
      const create = main(page).getByRole("button", { name: "Create", exact: true })
      assert.equal(await create.isDisabled(), true, "its proxies need an Exit")
      await main(page).getByText("Complete rule 2 to create", { exact: true }).waitFor()
      assert.equal(await main(page).locator("[data-slot=proxy-all] > span").innerText(), "Rule 2 and Everything else need a server. Pick one exit for both, or each below.",
        "it names the rule and Everything else it fills")
      await main(page).getByRole("combobox", { name: "Proxy exit for all" }).click()
      await opened(page).getByRole("option").filter({ hasText: "All Aurora" }).first().click()
      await until(async () => (await exitOfRule(page, 2).innerText()) === "All Aurora" && (await fallback.innerText()) === "All Aurora", "one pick for every proxy")
      assert.equal(await main(page).locator("[data-slot=proxy-all]").count(), 0, "nothing left to pick for all")
      await create.click()
      await until(() => new URL(page.url()).pathname.startsWith(`${BASE}split-routes/`), "the split route made opens")
      const [made] = daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(`${BASE}api/split-routes/`) && r.status === 200)
      const body = JSON.parse(made.body)
      const exitsOf = body.rules.map((r) => r.exit.kind)
      assert.deepEqual([body.name, body.default, exitsOf], ["RoscomVPN", { kind: "group", group: "all-aurora" }, ["block", "group", "direct", "direct"]])
    } finally {
      await close()
    }
  })

  test("its toast's Create split route opens a new split route of it from any page, whose Cancel goes back there", async () => {
    daemon.set({ listProfiles: new Map([[PROFILE_URL, PROFILE]]) })
    const { page, close } = await open("rule-lists")
    try {
      const add = await openAdd(page)
      await add.getByRole("textbox", { name: "URL or entries" }).fill(PROFILE_URL)
      await add.getByRole("button", { name: "Add 4 lists", exact: true }).click()
      await add.waitFor({ state: "detached" })
      const said = toast(page, "RoscomVPN added · 4 lists")
      await said.waitFor()
      await nav(page).getByRole("link", { name: /Events/ }).click()
      await until(() => new URL(page.url()).pathname === `${BASE}events`, "Events opens")
      await said.getByRole("button", { name: "Create split route" }).click()
      await main(page).getByRole("textbox", { name: "Name of RoscomVPN" }).waitFor()
      assert.equal(typeof fromProfileOf(page), "string")
      await main(page).getByRole("button", { name: "Cancel", exact: true }).click()
      await until(() => new URL(page.url()).pathname === `${BASE}events`, "back to Events")
    } finally {
      await close()
    }
  })

  test("a profile with no list to match on has no split route to make", async () => {
    seed(profile({ ...BLOCK, domainCount: 0 }, { ...PROXY, state: { ...PROXY.state, removedUpstream: true } }))
    const { page, close } = await open("rule-lists")
    try {
      const make = groupRow(page, "RoscomVPN").getByRole("button", { name: "Create split route" })
      await make.waitFor()
      assert.equal(await make.isDisabled(), true)
      assert.equal(await make.getAttribute("title"), "No list of this profile has entries to match yet")
    } finally {
      await close()
    }
  })

  test("added over a split route's rule, its lists' rules go in where the rule was, in the order they match, Block and Direct taken, a proxy to pick", async () => {
    daemon.set({ listProfiles: new Map([[PROFILE_URL, PROFILE]]) })
    seed(US)
    seedSplit([ruleView("r1", "us", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await listOfRule(page, 1).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "URL or entries" }).fill(PROFILE_URL)
      await add.getByRole("button", { name: "Insert 4 rules", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await until(async () => (await main(page).getByRole("listitem").filter({ has: page.locator("[data-field=list]") }).count()) === 4, "four rules")
      const names = await Promise.all([1, 2, 3, 4].map((n) => listOfRule(page, n).innerText()))
      assert.deepEqual(names, ["RoscomVPN · Block sites", "RoscomVPN · Proxy sites", "RoscomVPN · Direct sites", "RoscomVPN · Direct IPs"])
      const exits = await Promise.all([1, 2, 3, 4].map((n) => ruleAt(page, n).getByRole("combobox", { name: `Exit of rule ${n}` }).innerText()))
      assert.deepEqual(exits, ["Block", "Select exit", "Direct", "Direct"])
      await exitOfRule(page, 2).click()
      const menu = opened(page)
      await menu.getByRole("option").filter({ hasText: "All Aurora" }).first().waitFor()
      const values = await optionValues(menu)
      assert.equal(values.includes("direct") || values.includes("block"), false, `a proxy's Exit is a server's: ${values}`)
      await menu.getByRole("option").filter({ hasText: "All Aurora" }).first().click()
      await until(async () => (await exitOfRule(page, 2).innerText()) === "All Aurora", "its Exit picked")
      await exitOfRule(page, 1).click()
      assert.equal((await optionValues(opened(page))).includes("direct"), true, "a Block bucket's Exit is any")
      await page.keyboard.press("Escape")
      await main(page).getByRole("button", { name: "Save", exact: true }).click()
      await until(() => requests("PUT", "api/split-routes/sr-tv").some((r) => r.status === 200), "the split route saved")
      const body = sent("PUT", "api/split-routes/sr-tv")
      assert.deepEqual(body.rules.map((r) => r.exit.kind), ["block", "group", "direct", "direct"])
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
    } finally {
      await close()
    }
  })

  test("a rule's list has Edit at its end, opened over the draft, which keeps its edits, and the list's trouble is a mark of its own beside the picker", async () => {
    seed(US, bundle({ ...STREAMING, state: { ...STREAMING.state, missingTags: ["youtube"] } }))
    seedSplit([ruleView("r1", "us", { kind: "block" }), ruleView("r2", "streaming", { kind: "direct" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      const troubled = ruleAt(page, 2).getByRole("button", { name: "Edit Streaming" })
      assert.equal(await troubled.getAttribute("title"), "Edit Streaming", "Edit stays quiet")
      assert.doesNotMatch(await troubled.getAttribute("class"), /text-warning/)
      const mark = ruleAt(page, 2).locator("[data-slot=rule-trouble]")
      assert.equal(await mark.getAttribute("data-tone"), "warn")
      assert.equal(await mark.getAttribute("aria-label"), "Streaming: Missing tag: youtube. Edit the list's tags.")
      assert.equal(await ruleAt(page, 1).locator("[data-slot=rule-trouble]").count(), 0, "a healthy list has none")
      assert.equal(await ruleAt(page, 1).getByRole("button", { name: "Edit US streaming" }).getAttribute("title"), "Edit US streaming")
      await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).click()
      await opened(page).getByRole("option").filter({ hasText: "Direct" }).first().click()
      await ruleAt(page, 1).getByRole("button", { name: "Edit US streaming" }).click()
      const edit = dialog(page, "Edit rule list")
      const text = edit.getByRole("textbox", { name: "Entries" })
      await until(async () => (await text.inputValue()) === "video.example\n1.1.1.1/32\n", "the list's text")
      await until(() => text.evaluate((el) => el === document.activeElement && el.selectionStart === el.value.length), "the caret after its entries")
      await text.press("End")
      await text.pressSequentially("music.example\n")
      await edit.getByRole("button", { name: "Save", exact: true }).click()
      await edit.waitFor({ state: "detached" })
      assert.equal(JSON.parse(requests("PUT", "api/rule-lists/us").at(-1).body).origin.text, "video.example\n1.1.1.1/32\nmusic.example\n")
      assert.equal(new URL(page.url()).pathname, `${BASE}split-routes/sr-tv`, "the page stays")
      assert.equal(await ruleAt(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).innerText(), "Direct", "the draft keeps its edit")
      assert.equal(await main(page).getByRole("button", { name: "Save", exact: true }).isEnabled(), true)
      assert.equal(requests("PUT", "api/split-routes/sr-tv").length, 0, "the list's Save is no split route's")
    } finally {
      await close()
    }
  })

  test("a bundle's or a profile's lists fold under its name, short within it and whole on the rule, and a search that could start a list starts one", async () => {
    seed(US, bundle(), profile())
    seedSplit([ruleView("r1", "us", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await main(page).getByRole("button", { name: "Add rule" }).click()
      await listOfRule(page, 2).click()
      const menu = opened(page)
      await menu.getByRole("option", { name: /^RoscomVPN/ }).waitFor()
      assert.equal(await menu.getByRole("option", { name: /^Proxy sites/ }).count(), 0, "folded")
      await menu.getByRole("option", { name: /^RoscomVPN/ }).click()
      await menu.getByRole("option", { name: /^Proxy sites/ }).click()
      await until(async () => (await listOfRule(page, 2).innerText()) === "RoscomVPN · Proxy sites", "named whole on the rule")
      await listOfRule(page, 2).click()
      await opened(page).getByRole("option", { name: /^Proxy sites/ }).waitFor()
      await opened(page).getByRole("option", { name: /^Add all 2 lists/ }).waitFor()
      await opened(page).locator("[cmdk-input]").fill("stream")
      await opened(page).getByRole("option", { name: /^Streaming/ }).waitFor()
      await opened(page).locator("[cmdk-input]").fill("fresh.example")
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      assert.equal(await add.getByRole("textbox", { name: "URL or entries" }).inputValue(), "fresh.example", "what was searched for")
      assert.equal(await add.getByRole("textbox", { name: "Name" }).inputValue(), "fresh.example")
      await add.getByRole("button", { name: "Add", exact: true }).click()
      await add.waitFor({ state: "detached" })
      await until(async () => (await listOfRule(page, 2).innerText()) === "fresh.example", "the rule has it")
    } finally {
      await close()
    }
  })

  test("Add all keeps the rule's own list, its profile's other lists after it in their order", async () => {
    seed(US, profile())
    seedSplit([ruleView("r1", "us", { kind: "direct" }), ruleView("r2", "p-proxy", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await listOfRule(page, 2).click()
      await opened(page).getByRole("option", { name: /^Add all 2 lists/ }).click()
      await until(async () => (await main(page).getByRole("listitem").filter({ has: page.locator("[data-field=list]") }).count()) === 4, "two rules more")
      const names = await Promise.all([1, 2, 3, 4].map((n) => listOfRule(page, n).innerText()))
      assert.deepEqual(names, ["US streaming", "RoscomVPN · Proxy sites", "RoscomVPN · Block sites", "RoscomVPN · Direct IPs"])
      const exits = await Promise.all([1, 2, 3, 4].map((n) => exitOfRule(page, n).innerText()))
      assert.deepEqual(exits, ["Direct", "Block", "Block", "Direct"], "the rule kept keeps its Exit")
    } finally {
      await close()
    }
  })

  test("Add all fills an empty rule, and past the 32-rule limit inserts nothing and says so", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ruleList(`l${i}`, `List ${String(i).padStart(2, "0")}`, `site${i}.example\n`))
    seed(...many, profile())
    seedSplit([...many.map((l, i) => ruleView(`r${i}`, l.id, { kind: "block" })), ruleView("r30", "p-proxy", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await listOfRule(page, 31).click()
      await opened(page).getByRole("option", { name: /^Add all 2 lists/ }).click()
      await toast(page, "2 lists not inserted").waitFor()
      assert.equal(await main(page).getByRole("listitem").filter({ has: page.locator("[data-field=list]") }).count(), 31, "every rule kept, none added")
      assert.equal(await listOfRule(page, 31).innerText(), "RoscomVPN · Proxy sites")
    } finally {
      await close()
    }
  })

  test("Add all over an empty rule takes its place, a proxied bucket's Exit a server's", async () => {
    seed(US, ruleList("spare", "Spare", "spare.example\n"), profile())
    seedSplit([ruleView("r1", "us", { kind: "direct" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await main(page).getByRole("button", { name: "Add rule" }).click()
      await listOfRule(page, 2).click()
      await opened(page).getByRole("option", { name: /^RoscomVPN/ }).click()
      await opened(page).getByRole("option", { name: /^Add all 3 lists/ }).click()
      await until(async () => (await main(page).getByRole("listitem").filter({ has: page.locator("[data-field=list]") }).count()) === 4, "the empty rule and two more")
      const names = await Promise.all([2, 3, 4].map((n) => listOfRule(page, n).innerText()))
      assert.deepEqual(names, ["RoscomVPN · Block sites", "RoscomVPN · Proxy sites", "RoscomVPN · Direct IPs"])
      await exitOfRule(page, 3).click()
      await opened(page).getByRole("option").filter({ hasText: "All Aurora" }).first().waitFor()
      assert.equal((await optionValues(opened(page))).includes("direct"), false)
      await page.keyboard.press("Escape")
      await listOfRule(page, 3).click()
      await opened(page).getByRole("option", { name: /^Spare/ }).click()
      await until(async () => (await listOfRule(page, 3).innerText()) === "Spare", "another list picked")
      await exitOfRule(page, 3).click()
      assert.equal((await optionValues(opened(page))).includes("direct"), true, "another list's Exit is any")
    } finally {
      await close()
    }
  })

  test("a list another rule holds is never used again by its URL", async () => {
    seed(COMMUNITY, US)
    seedSplit([ruleView("r1", "community", { kind: "block" }), ruleView("r2", "us", { kind: "direct" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await listOfRule(page, 2).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const add = dialog(page, "Add rule list")
      await add.getByRole("textbox", { name: "URL or entries" }).fill("https://lists.example/community")
      await add.getByText("Already in this split route", { exact: true }).waitFor()
      assert.equal(await add.getByRole("button", { name: "Use Community" }).count(), 0)
      assert.equal(await add.getByRole("button", { name: "Add", exact: true }).isDisabled(), true)
      await add.getByRole("button", { name: "Cancel" }).click()
      const ask = page.getByRole("alertdialog", { name: "Discard changes?" })
      await ask.getByRole("button", { name: "Keep editing" }).click()
      assert.equal(await add.getByRole("textbox", { name: "URL or entries" }).inputValue(), "https://lists.example/community", "Keep editing keeps what was typed")
      await page.keyboard.press("Escape")
      await ask.getByRole("button", { name: "Discard" }).click()
      await add.waitFor({ state: "detached" })

      await listOfRule(page, 1).click()
      await opened(page).getByRole("button", { name: "New rule list…" }).click()
      const own = dialog(page, "Add rule list")
      await own.getByRole("textbox", { name: "URL or entries" }).fill("https://lists.example/community")
      assert.equal(await own.getByRole("button", { name: "Use Community", exact: true }).isEnabled(), true, "the rule's own list is its to use")
    } finally {
      await close()
    }
  })

  test("each opening unfolds the group of the list picked", async () => {
    seed(US, profile())
    seedSplit([ruleView("r1", "us", { kind: "block" })])
    const { page, close } = await open("split-routes/sr-tv")
    try {
      await listOfRule(page, 1).click()
      await opened(page).locator("[cmdk-input]").fill("Proxy sites")
      await opened(page).getByRole("option", { name: /^Proxy sites/ }).click()
      await until(async () => (await listOfRule(page, 1).innerText()) === "RoscomVPN · Proxy sites", "picked")
      await listOfRule(page, 1).click()
      await opened(page).getByRole("option", { name: /^Proxy sites/ }).waitFor({ timeout: 2_000 })
    } finally {
      await close()
    }
  })

  test("phone bundle row keeps both its name and rolled-up trouble readable at 390px", async () => {
    seed(bundle({ ...STREAMING, state: { ...STREAMING.state, failureCode: "missing_tag", missingTags: ["youtube"] } }))
    const { page, close } = await open("rule-lists", { width: 390, height: 844, touch: true })
    try {
      const btn = fold(page, "geosite.dat")
      await btn.waitFor()
      const nameBox = await btn.locator('[title="geosite.dat"]').boundingBox()
      assert.ok(nameBox && nameBox.width >= 50, `bundle name stays readable at 390px (got ${nameBox?.width})`)
      const trouble = btn.locator('[title^="Missing tag"]')
      await trouble.waitFor()
      const clipped = await trouble.evaluate((el) => el.scrollWidth > el.clientWidth + 1)
      assert.equal(clipped, false, "rolled-up trouble is not clipped at 390px")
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
