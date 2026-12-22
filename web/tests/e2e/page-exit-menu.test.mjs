// The page end to end against the fake daemon: a slot's Exit menu.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, library, manualList, routeOf, rule, server, slotView, troubledSources } from "./fake-daemon.mjs"
import {
  servePage, BASE, daemon, ENGINES, highlightOf, manyServers, nav, open, opened, readsAnswered, requests, shownWords, tile, toneOf,
  until,
} from "./page-harness.mjs"

servePage()

describe("the Exit menu", () => {
  test("17. over 80 servers the Exit menu draws the first 80 and Show all, which draws the rest with the highlight on the first of them; a search finds any of them without it, and 80 are all drawn with none", async () => {
    manyServers(358)
    const ordered = daemon.catalogue().map((row) => "server:" + row.id).toSorted()
    const { page, close } = await open("")
    try {
      const menu = page.getByRole("dialog")
      const options = menu.locator('[data-value^="server:l-"]')
      const all = menu.getByText(/^Show all \d+ servers$/)
      const openMenu = async () => {
        await page.getByRole("combobox", { name: "Exit of EU" }).click()
        await options.first().waitFor()
      }
      await openMenu()
      assert.equal(await options.count(), 80)
      assert.equal(await all.innerText(), "Show all 358 servers")

      const search = menu.getByPlaceholder("Search")
      await search.fill("Node 350x")
      await until(async () => (await options.first().getAttribute("data-value")) === "server:l-350", "the best match first")
      assert.equal(await all.count(), 0, "nothing more to show")
      await search.fill("Node 3")
      await until(async () => (await options.count()) === 80, "a search of more than 80 matches")
      const matching = Array.from({ length: 358 }, (_, i) => i + 1).filter((i) => String(i).includes("3")).length
      assert.match(await all.innerText(), /^Show all \d+ servers$/)
      assert.ok(Number(/\d+/.exec(await all.innerText())[0]) >= matching, "every match counted")
      assert.equal(await menu.locator("[cmdk-item]").last().innerText(), await all.innerText(), "last, whatever the search ranks")
      await search.fill("")
      await until(async () => (await all.innerText()) === "Show all 358 servers", "the whole list again")
      assert.deepEqual(await options.evaluateAll((os) => os.map((o) => o.dataset.value)), ordered.slice(0, 80), "in its own order")

      await all.click()
      await until(async () => (await options.count()) === 358, "every server")
      assert.equal(await all.count(), 0)
      await until(async () => JSON.stringify(await highlightOf(menu)) === JSON.stringify({ drawn: [ordered[80]], named: ordered[80] }), "the highlight on the first of the rest")
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })
      await openMenu()
      assert.equal(await options.count(), 80, "opened again, the first 80")
      await search.fill("Node 358x")
      await until(async () => (await highlightOf(menu)).drawn[0] === "server:l-358", "the last server, highlighted")
      await page.keyboard.press("Enter")
      await until(() => daemon.slot("eu").exit.server === "l-358", "picked")
    } finally {
      await close()
    }

    daemon.reset()
    manyServers(80)
    const few = await open("")
    try {
      await few.page.getByRole("combobox", { name: "Exit of EU" }).click()
      await until(async () => (await few.page.getByRole("dialog").locator('[data-value^="server:l-"]').count()) === 80, "every server")
      assert.equal(await few.page.getByText(/^Show all/).count(), 0)
    } finally {
      await few.close()
    }
  })

  test("17. an Exit with no servers keeps its row, muted, with its Trouble words under its name and Open at its end: only Open closes the menu and opens its page once, and a press on the row or Enter picks and opens nothing", async () => {
    const among = (values) => ({ not: false, values })
    daemon.set({ groups: new Map([["none", groupView("none", 1, { name: "Nothing", members: { sources: among([]), countries: among(["ZZ"]), protocols: among([]), include: "", exclude: "", box: null } })]]) })
    const { page, close } = await open("")
    try {
      await page.evaluate(() => {
        const push = history.pushState.bind(history)
        window.pushes = 0
        history.pushState = (...args) => { window.pushes++; return push(...args) }
      })
      const option = page.getByRole("dialog").locator('[data-value="group:none"]')
      const openMenu = async () => {
        await page.getByRole("combobox", { name: "Exit of EU" }).click()
        await option.waitFor()
      }
      const opensOnce = async (how, press) => {
        const before = await page.evaluate(() => window.pushes)
        await press()
        await page.waitForURL(/\/groups\/none$/)
        await until(async () => (await page.getByRole("dialog").count()) === 0, `${how}: the menu closes`)
        assert.equal(await page.evaluate(() => window.pushes) - before, 1, `${how}: one navigation`)
        await page.goBack()
      }
      await openMenu()
      const [name, words] = await option.locator("span.flex-col > span").allInnerTexts()
      assert.deepEqual([name, words], ["Nothing", "No servers"], "its words stand on a line of their own under its name")
      assert.equal(await toneOf(option.getByText("No servers", { exact: true })), "bad")
      assert.equal(await toneOf(option.getByText("Nothing", { exact: true })), "muted", "its name is drawn as one that can't be picked")
      const openLink = option.getByRole("link", { name: "Open" })
      assert.equal(await openLink.getAttribute("href"), "/proxy/groups/none")
      assert.equal(await openLink.getAttribute("tabindex"), null, "Open is a keyboard stop of its own")
      assert.equal(await option.getByText("—").count(), 0, "Open stands where the dashes stood")
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").filter({ has: page.getByText("0", { exact: true }) }).count(), 0, "no card")
      const stays = async (how, press) => {
        const before = await page.evaluate(() => window.pushes)
        await press()
        await page.waitForTimeout(300)
        assert.equal(await page.evaluate(() => window.pushes) - before, 0, `${how}: no navigation`)
        assert.equal(await option.count(), 1, `${how}: the menu stays open`)
      }
      await stays("a press on its name", () => option.getByText("Nothing", { exact: true }).click())
      await page.keyboard.type("Nothing")
      await until(async () => (await option.getAttribute("data-selected")) === "true", "the search highlights it")
      await stays("Enter", () => page.keyboard.press("Enter"))
      await opensOnce("a press on Open", () => openLink.click())
      assert.equal(requests("PUT", "api/slots/eu").length, 0, "nothing is picked")
    } finally {
      await close()
    }
  })

  test("17. a source whose servers are all missing has no servers in the Exit menu as in the list: its row says how many are missing with Open, and Open opens its page and picks nothing", async () => {
    const ids = daemon.catalogue().filter((l) => l.source === "aurora").map((l) => l.id)
    const words = ids.length === 1 ? "1 server missing" : `All ${ids.length} missing`
    /* A missing server stays in sight while a group whose box condition is set still ticks it. */
    daemon.set({
      catalogue: daemon.catalogue().map((l) => (l.source === "aurora" ? { ...l, presence: "missing", missingSince: new Date().toISOString() } : l)),
      groups: new Map(daemon.groups().map((g) => [g.id, { ...g, members: { ...g.members, box: "ticked" }, ticked: [...new Set([...g.ticked, ...ids])] }])),
    })
    const { page, close } = await open("")
    try {
      await nav(page).locator('a[href$="/sources/aurora"]').getByText(words, { exact: true }).waitFor()
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const option = page.getByRole("dialog").locator('[data-value="source:aurora"]')
      await option.getByRole("link", { name: "Open" }).waitFor({ timeout: 5000 })
      assert.equal(await option.getByText(words, { exact: true }).count(), 1, "its words under its name")
      assert.equal(await option.getByText("—").count(), 0, "Open stands where the dashes stood")
      await option.getByRole("link", { name: "Open" }).click()
      await page.waitForURL(/\/sources\/aurora$/)
      assert.equal(requests("PUT", "api/slots/eu").length, 0, "nothing is picked")
    } finally {
      await close()
    }
  })

  test("17. missing servers no slot, route or group names are gone from the page: their source says No servers, and no list shows them", async () => {
    daemon.set({ catalogue: daemon.catalogue().map((l) => (l.source === "aurora" ? { ...l, presence: "missing", missingSince: new Date().toISOString() } : l)) })
    const { page, close } = await open("servers")
    try {
      await nav(page).locator('a[href$="/sources/aurora"]').getByText("No servers", { exact: true }).waitFor()
      assert.equal(await nav(page).locator('a[href$="/sources/aurora"]').getByText(/missing/).count(), 0, "no count of missing servers")
      await page.locator("tbody tr").first().waitFor().catch(() => {})
      for (const name of daemon.catalogue().filter((l) => l.source === "aurora").map((l) => l.label)) {
        assert.equal(await page.locator("tbody tr").filter({ has: page.getByRole("button", { name, exact: true }) }).count(), 0, `${name} not in All servers`)
      }
    } finally {
      await close()
    }
  })

  test("17. a source with no server to take over is never picked, whatever its words: its first refresh failed, it expired, all its servers are missing and named nowhere, so it has none, or the server list is unread; Enter opens nothing, Open opens its page, and one whose first refresh runs takes no press", async () => {
    const t = troubledSources()
    const catalogue = t.servers.filter((l) => l.source !== "expired").map((l) => (l.source === "steady" ? { ...l, presence: "missing", missingSince: new Date().toISOString() } : l))
    daemon.set({
      catalogue, sources: new Map(t.sources.map((x) => [x.id, x])), refreshes: t.refreshes, analytics: t.analytics,
      slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "direct" } })]]),
    })
    const unpickable = [["broken", "Broken", /^Initial refresh failed$/], ["expired", "Northwind", /^Expired 2d ago/], ["steady", "Steady", /^No servers$/]]
    const check = async (read) => {
      const { page, close } = await open("")
      try {
        const menu = page.getByRole("dialog")
        const openMenu = async () => {
          await page.getByRole("combobox", { name: "Exit of EU" }).click()
          await menu.getByPlaceholder("Search").fill("")
          await menu.locator('[data-value="source:broken"]').waitFor()
        }
        await openMenu()
        assert.equal(await menu.locator('[data-value="source:new"]').getAttribute("aria-disabled"), "true", "the first refresh runs: no press")
        for (const [id, name, words] of unpickable) {
          const option = menu.locator(`[data-value="source:${id}"]`)
          await option.getByRole("link", { name: "Open" }).waitFor({ timeout: 5000 })
          if (read) assert.match((await option.locator("span.flex-col > span").nth(1).innerText()).replace(/\s+/g, " ").trim(), words, `${id}: its words under its name`)
          await menu.getByPlaceholder("Search").fill(name)
          await until(async () => (await option.getAttribute("data-selected")) === "true", `${id}: the search highlights it`)
          await page.keyboard.press("Enter")
          await page.waitForTimeout(200)
          assert.equal(await option.count(), 1, `${id}: Enter on its row leaves the menu open`)
          await option.getByRole("link", { name: "Open" }).click()
          await page.waitForURL(new RegExp(`/sources/${id}$`))
          await page.goBack()
          await openMenu()
        }
        assert.equal(requests("PUT", "api/slots/eu").length, 0, "nothing is picked")
      } finally {
        await close()
      }
    }
    await check(true)
    daemon.set({ readFails: { "api/servers": 1000 } })
    await check(false)
  })

  test("17. an Exit on a source with a routing fault tones its own kind mark in the fault's colour, with no second mark after its name, and a pool whose only trouble is its week's failovers is no fault", async () => {
    const t = troubledSources()
    /* Soon's one trouble left is its week's 9 failovers, and Limit's a failing refresh. */
    const quota = (x, quota) => ({ ...x.origin.provider, quota: { ...x.origin.provider.quota, ...quota } })
    const failingOver = t.sources.map((x) => (x.id === "soon" ? { ...x, origin: { ...x.origin, fetch: { ...x.origin.fetch, failures: 0, failureCode: null }, provider: quota(x, { limit: null, expires: null }) } }
      : x.id === "limit" ? { ...x, origin: { ...x.origin, provider: quota(x, { limit: null }) } } : x))
    const up = t.servers.find((s) => s.source === "steady").health
    const servers = t.servers.map((s) => (s.source === "soon" ? { ...s, health: up } : s))
    daemon.set({
      catalogue: servers, sources: new Map(failingOver.map((x) => [x.id, x])), refreshes: new Map([...t.refreshes].map(([id, r]) => [id, id === "soon" ? [] : r])), analytics: t.analytics,
      slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "source", source: "soon" } })], ["lab", slotView("lab", 3, { name: "Lab", exit: { kind: "source", source: "limit" } })]]),
    })
    const { page, close } = await open("")
    try {
      const eu = page.getByRole("combobox", { name: "Exit of EU" })
      const lab = page.getByRole("combobox", { name: "Exit of Lab" })
      await eu.getByText("Soon", { exact: true }).waitFor()
      await until(async () => (await nav(page).getByRole("link", { name: /^Soon/ }).locator("[data-slot=status-dot][data-tone=warn]").count()) === 1, "Soon's sidebar icon carries amber corner status dot once analytics land")
      assert.equal(await eu.locator("[data-entity]").getAttribute("data-trouble"), null, "failovers alone tone nothing")
      assert.equal(await eu.locator("svg[data-fault]").count(), 0, "and draw no fault mark")
      await until(async () => (await lab.locator("[data-entity]").getAttribute("data-trouble")) === "warn", "a failing refresh adds Limit's amber corner dot")
      assert.equal(await lab.locator("[data-slot=status-dot][data-tone=warn]").count(), 1)
      assert.deepEqual([await lab.locator("[data-slot=exit-trouble]").count(), await lab.locator("svg[data-fault]").count()], [0, 0], "no second mark after its name")
      assert.match(await lab.getByText("Limit", { exact: true }).getAttribute("title"), /^Limit · /, "its name's title says the fault")
    } finally {
      await close()
    }
  })

  test("17. a failed box on an Exit with no servers says No servers in its Trouble words with Open to that Exit's page", async () => {
    const among = (values) => ({ not: false, values })
    daemon.set({
      groups: new Map([["none", groupView("none", 1, { name: "Nothing", members: { sources: among([]), countries: among(["ZZ"]), protocols: among([]), include: "", exclude: "", box: null } })]]),
      slots: new Map([["eu", { ...daemon.slot("eu"), exit: { kind: "group", group: "none" }, status: "failed", downReason: "noUsableServer", appliedServer: null, server: null }]]),
    })
    const { page, close } = await open("")
    try {
      const line = tile(page, "EU").locator("[data-slot=slot-line]")
      await line.getByText("No servers", { exact: true }).waitFor()
      assert.equal(await toneOf(line.getByText("No servers", { exact: true })), "bad")
      assert.equal((await line.innerText()).replace(/\s+/g, " ").trim(), "No servers Open", "the Trouble words and Open, as Enable is drawn")
      await line.getByRole("link", { name: "Open" }).click()
      await page.waitForURL(/\/groups\/none$/)
    } finally {
      await close()
    }
  })

  test("17. the Exit menu has Direct, Block, sources, groups and every server its sources list, with the Servers table's facts", async () => {
    daemon.set({
      catalogue: [server("l-ams", "Amsterdam", "NL", 15), server("l-fra", "Frankfurt", "DE", 9), server("l-ori", "EDGE-Amsterdam", "NL", 40)],
      groups: new Map([["all-aurora", groupView("all-aurora", 1, { name: "All Aurora", members: { sources: { not: false, values: ["aurora"] }, countries: { not: false, values: [] }, protocols: { not: false, values: [] }, include: "", exclude: "", box: null } }, ["eu"])], ["one", groupView("one", 1, { name: "Only one", members: { sources: { not: false, values: [] }, countries: { not: false, values: [] }, protocols: { not: false, values: [] }, include: "", exclude: "", box: "ticked" }, ticked: ["l-ams"] })]]),
    })
    const { page, close } = await open("")
    try {
      const menu = page.getByRole("combobox", { name: "Exit of EU" })
      await menu.click()
      const list = page.getByRole("dialog")
      await list.getByText("Frankfurt").waitFor()
      const words = await list.innerText()
      for (const exit of ["Direct", "Block", "Aurora", "All Aurora", "Only one"]) assert.ok(words.includes(exit), exit)
      for (const column of ["Ping", "Stability"]) assert.ok(words.includes(column), column)
      assert.doesNotMatch(words, /Score/)
      assert.doesNotMatch(words, /Up 7d/)
      assert.ok(words.includes("EDGE-Amsterdam"), "every server its source lists is offered")
      const [before, after] = await list.locator('[data-value="server:l-ams"]').evaluate((o) => {
        const name = o.querySelector("[data-slot=option-name]")
        const quiet = name.nextElementSibling
        const walker = document.createTreeWalker(quiet, NodeFilter.SHOW_TEXT)
        const chars = []
        for (let node = walker.nextNode(); node; node = walker.nextNode()) for (let i = 0; i < node.length; i++) chars.push([node, i])
        const at = (n) => { const r = document.createRange(); r.setStart(...chars[n]); r.setEnd(chars[n][0], chars[n][1] + 1); return r.getBoundingClientRect() }
        const dot = chars.findIndex(([node, i]) => node.data[i] === "·")
        return [at(dot).left - name.getBoundingClientRect().right, at(dot + 2).left - at(dot).right]
      })
      assert.ok(before > 1 && Math.abs(before - after) <= 1, `the dot between a server's name and its source has a space each side: ${before} before, ${after} after`)
      const all = list.getByRole("option", { name: /All Aurora/ })
      assert.match(await all.innerText(), /9 \/ 13 ms/, "a group's row has its first choice's ping")
      assert.match(await all.innerText(), /9 \/ 13 ms\s*Stability 4 of 4\. No failure in the last 7 days\. Active 7 days in the last 7 days\.$/, "and its first choice's stability")
      await page.getByPlaceholder("Search").fill("nothing like it")
      await list.getByText("No match").waitFor()
      await page.getByPlaceholder("Search").fill("frank")
      await list.getByText("Frankfurt").click()
      const put = await until(() => requests("PUT", "api/slots/eu")[0], "the assignment")
      assert.equal(put.ifMatch, '"3"')
      assert.deepEqual(JSON.parse(put.body), { kind: "setExit", exit: { kind: "server", server: "l-fra" }, duration: "always" })
      await until(async () => /Frankfurt/.test(await menu.innerText()), "the box's new Exit")
    } finally {
      await close()
    }
  })

  test("17. once the server list's read has failed a slot on a server is a quiet dash on its line and in its Exit, and the Exit menu's servers are the failed read with Retry, never Unknown server", async () => {
    daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "server", server: "l-ams" } })]]), readFails: { "api/servers": 10 } })
    const { page, close } = await open("")
    try {
      const box = tile(page, "EU")
      const dash = box.locator("[data-slot=slot-line]").getByText("Server unavailable", { exact: true })
      await dash.waitFor({ state: "attached" })
      assert.equal(await toneOf(dash.locator("..")), "muted", "a muted dash")
      assert.equal(await box.locator("[data-slot=slot-line]").getByRole("button", { name: /^Server: / }).count(), 0, "no failed mark's button")
      assert.doesNotMatch(await box.innerText(), /Unknown server/)
      const exit = page.getByRole("combobox", { name: "Exit of EU" })
      assert.equal(await exit.getByText("Server unavailable", { exact: true }).count(), 1, "the Exit's server a dash too")
      assert.equal(await exit.locator("svg[data-fault]").count(), 0, "with no fault mark")
      await exit.click()
      const menu = page.getByRole("dialog")
      const failed = menu.getByRole("alert")
      await failed.waitFor()
      assert.equal((await failed.innerText()).replace(/\s+/g, " ").trim(), "HTTP 502 Retry", "the servers' place holds the reason and Retry")
      assert.equal(await menu.locator('[data-value^="reading:"]').count(), 0, "nothing waits once the read has failed")
      daemon.set({ readFails: {} })
      await failed.getByRole("button", { name: "Retry" }).click()
      await menu.locator('[data-value="server:l-ams"]').waitFor()
      await page.keyboard.press("Escape")
      await box.getByText("15 / 21 ms").waitFor()
      assert.equal(await shownWords(exit), "Amsterdam", "Retry reads the list, and the name stands")
    } finally {
      await close()
    }
  })

  test("17. Enter on the Exit menu's Retry for the failed server list reads the list again and picks nothing", async () => {
    daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "server", server: "l-ams" } })]]), readFails: { "api/servers": 10 } })
    const { page, close } = await open("")
    try {
      const exit = page.getByRole("combobox", { name: "Exit of EU" })
      await exit.getByText("Server unavailable", { exact: true }).waitFor({ state: "attached" })
      await exit.click()
      const retry = page.getByRole("dialog").getByRole("alert").getByRole("button", { name: "Retry" })
      await retry.waitFor()
      const isFocused = () => retry.evaluate((el) => el === document.activeElement)
      for (let tabs = 0; tabs < 8 && !(await isFocused()); tabs++) await page.keyboard.press("Tab")
      assert.ok(await isFocused(), "Tab reaches Retry")
      daemon.set({ readFails: {} })
      const reads = requests("GET", "api/servers").length
      await page.keyboard.press("Enter")
      await until(() => requests("GET", "api/servers").length === reads + 1, "Enter on Retry reads the server list again")
      await page.getByRole("dialog").locator('[data-value="server:l-ams"]').waitFor()
      assert.equal(daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(BASE + "api/slots/")).length, 0, "no slot write")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-ams" }, "EU keeps its Exit")
    } finally {
      await close()
    }
  })

  test("17. a failed re-read of the server list keeps the servers it had in the Exit menu, its Servers hold the reason and Retry, and a search that matches none of them leaves the failure to say why, with no No match", async () => {
    daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "server", server: "l-ams" } })]]) })
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      daemon.set({ readFails: { "api/servers": 10 } })
      daemon.prependServer()
      await until(() => requests("GET", "api/servers").at(-1)?.status === 502, "the re-read failed")
      daemon.changeSlot("eu", { exit: { kind: "server", server: "l-ber" } })
      const exit = page.getByRole("combobox", { name: "Exit of EU" })
      await exit.getByText("Server unavailable", { exact: true }).waitFor({ state: "attached" })
      await exit.click()
      const menu = page.getByRole("dialog")
      await menu.locator('[data-value="server:l-ams"]').waitFor()
      const retry = menu.getByRole("alert").getByRole("button", { name: "Retry" })
      assert.equal(await retry.count(), 1, "the failed re-read stands in Servers with Retry")
      await page.keyboard.type("Berlin")
      await page.waitForTimeout(300)
      assert.equal(await menu.getByText("No match", { exact: true }).count(), 0, "a search over a failed read says no No match: the failure says why it finds nothing")
      assert.match(await menu.getByRole("alert").innerText(), /HTTP 502/, "the failure's reason stands")
      assert.equal(await menu.getByRole("option").count(), 0, "the search still filters the servers the list had")
      assert.equal(await retry.count(), 1, "Retry stands whatever the search holds")
    } finally {
      await close()
    }
  })

  /** EU on Amsterdam, the server list read, then its re-read failed, and EU's Exit menu open on the servers the list had. */
  async function menuOverFailedReread(page) {
    await tile(page, "EU").getByText("15 / 21 ms").waitFor()
    daemon.set({ readFails: { "api/servers": 10 } })
    daemon.prependServer()
    await until(() => requests("GET", "api/servers").at(-1)?.status === 502, "the re-read failed")
    await page.getByRole("combobox", { name: "Exit of EU" }).click()
    const menu = page.getByRole("dialog")
    await menu.locator('[data-value="server:l-ams"]').waitFor()
    await menu.getByRole("alert").waitFor()
    return menu
  }
  const focused = (locator) => locator.evaluate((el) => el === document.activeElement)
  const slotWrites = () => daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(BASE + "api/slots/"))
  const onAmsterdam = () => ({ slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "server", server: "l-ams" } })]]) })

  test("17. a failed re-read of the server list draws no column heading over a search that leaves no server, so Enter two Tabs from the search writes no Exit", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      const menu = await menuOverFailedReread(page)
      await page.keyboard.type("Block")
      await page.waitForTimeout(300)
      assert.equal(await menu.locator("[cmdk-group]:not([hidden]) [cmdk-group-heading]").count(), 0, "no heading stands over no server")
      await page.keyboard.press("Tab")
      await page.keyboard.press("Tab")
      await page.keyboard.press("Enter")
      await page.waitForTimeout(500)
      assert.equal(slotWrites().length, 0, "no slot write")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-ams" }, "EU keeps its Exit")
    } finally {
      await close()
    }
  })

  test("17. one Tab from the Exit menu's search goes past the headers' Stability to Switch for, and a press on Stability opens its card and writes no Exit", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      await menu.locator('[data-value="server:l-ams"]').waitFor()
      await page.keyboard.press("Tab")
      assert.ok(await focused(menu.getByRole("radiogroup", { name: "Switch for" }).getByRole("radio", { name: "Always" })), "one Tab reaches Switch for")
      const stability = menu.locator('[cmdk-group-heading] button[aria-label="Stability"]').first()
      assert.equal(await stability.getAttribute("tabindex"), "-1", "no header's Stability is a stop")
      await stability.click()
      const card = page.locator("[role=tooltip]").filter({ hasText: "Moderate" })
      await card.waitFor()
      await page.waitForTimeout(300)
      assert.equal(slotWrites().length, 0, "no slot write")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-ams" }, "EU keeps its Exit")
      assert.equal(await menu.isVisible(), true, "the menu stays open")
    } finally {
      await close()
    }
  })

  test("17. the Exit the route is on reads as current, in the medium weight beside the violet check, and no other row does", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      await menu.locator('[data-value="server:l-ams"]').waitFor()
      assert.deepEqual(await menu.locator("[cmdk-item][data-current=true]").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-value"))), ["server:l-ams"])
      const look = (value) => menu.locator(`[cmdk-item][data-value="${value}"]`).evaluate((r) => ({ weight: getComputedStyle(r).fontWeight, bar: getComputedStyle(r, "::before").content !== "none", check: r.querySelector("svg.lucide-check") !== null }))
      assert.deepEqual(await look("server:l-ams"), { weight: "500", bar: true, check: false })
      assert.deepEqual(await look("direct"), { weight: "400", bar: false, check: false }, "Direct, highlighted first, isn't taken for it")
    } finally {
      await close()
    }
  })

  test("17. an arrow from the Exit menu's Retry for the failed server list gives the keys back to the search, so Enter picks the option the arrow highlighted", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      const menu = await menuOverFailedReread(page)
      await page.keyboard.type("Paris")
      const retry = menu.getByRole("alert").getByRole("button", { name: "Retry" })
      for (let tabs = 0; tabs < 8 && !(await focused(retry)); tabs++) await page.keyboard.press("Tab")
      assert.ok(await focused(retry), "Tab reaches Retry")
      await page.keyboard.press("ArrowDown")
      assert.ok(await focused(menu.locator("[cmdk-input]")), "the arrow gives the keys back to the search")
      assert.equal(await menu.locator('[cmdk-item][aria-selected="true"]').getAttribute("data-value"), "server:l-par", "and highlights Paris")
      await page.keyboard.press("Enter")
      await until(() => slotWrites().length === 1, "Enter picks Paris")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-par" })
    } finally {
      await close()
    }
  })

  test("17. End on the Exit menu's Retry gives the keys to the search, which highlights the last server, scrolls it into view and names it its active option, so Enter picks it", async () => {
    const zurich = Array.from({ length: 30 }, (_, i) => server(`l-z${String(i).padStart(2, "0")}`, `Zurich ${i}`, "CH", 20 + i))
    daemon.set({ ...onAmsterdam(), catalogue: [...daemon.catalogue(), ...zurich] })
    const { page, close } = await open("")
    try {
      const menu = await menuOverFailedReread(page)
      const search = menu.locator("[cmdk-input]")
      const retry = menu.getByRole("alert").getByRole("button", { name: "Retry" })
      const last = menu.locator('[cmdk-item]:not([aria-disabled="true"])').last()
      await page.keyboard.press("Home")
      await page.keyboard.press("ArrowDown")
      assert.equal(await menu.locator('[cmdk-item][aria-selected="true"]').getAttribute("data-value"), "block", "Block is highlighted")
      for (let tabs = 0; tabs < 8 && !(await focused(retry)); tabs++) await page.keyboard.press("Tab")
      assert.ok(await focused(retry), "Tab reaches Retry")
      await page.keyboard.press("End")
      assert.ok(await focused(search), "the keys are back in the search")
      assert.equal(await last.getAttribute("aria-selected"), "true", "the last server is highlighted")
      assert.equal(await search.getAttribute("aria-activedescendant"), await last.getAttribute("id"), "the search names it its active option")
      assert.ok(await last.evaluate((row) => {
        const list = row.closest("[cmdk-list]").getBoundingClientRect(), r = row.getBoundingClientRect()
        return r.top >= list.top && r.bottom <= list.bottom
      }), "it is scrolled into view")
      await page.keyboard.press("Enter")
      await until(() => slotWrites().length === 1, "Enter picks the last server")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-z29" })
    } finally {
      await close()
    }
  })

  for (const [key, words, reached] of [["ArrowUp", "Up, with no row above it, highlights and names no row", null], ["Meta+ArrowUp", "Command+Up highlights and names the first row", "direct"]]) {
    test(`17. on the Exit menu's Retry, above every row, ${words}, and Enter writes the row the search names`, async () => {
      daemon.set(onAmsterdam())
      const { page, close } = await open("")
      try {
        const menu = await menuOverFailedReread(page)
        const retry = menu.getByRole("alert").getByRole("button", { name: "Retry" })
        await page.keyboard.press("Home")
        await page.keyboard.press("ArrowDown")
        assert.deepEqual(await highlightOf(menu), { drawn: ["block"], named: "block" }, "Block is highlighted and named")
        for (let tabs = 0; tabs < 8 && !(await focused(retry)); tabs++) await page.keyboard.press("Tab")
        assert.ok(await focused(retry), "Tab reaches Retry")
        await page.keyboard.press(key)
        assert.ok(await focused(menu.locator("[cmdk-input]")), "the keys are back in the search")
        assert.deepEqual(await highlightOf(menu), { drawn: reached ? [reached] : [], named: reached }, "the search names the row it draws highlighted")
        await page.keyboard.press("Enter")
        if (reached) {
          await until(() => slotWrites().length === 1, "Enter picks the named row")
          assert.deepEqual(daemon.slot("eu").exit, { kind: reached })
        } else {
          await page.waitForTimeout(300)
          assert.equal(slotWrites().length, 0, "no slot write")
          assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-ams" }, "EU keeps its Exit")
        }
      } finally {
        await close()
      }
    })
  }

  test("17. the Exit menu's search names the row it highlights as the menu opens and as typing narrows it, so Enter writes that row", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      await menu.locator('[data-value="server:l-ams"]').waitFor()
      await until(async () => (await highlightOf(menu)).drawn[0] === "server:l-ams", "the menu opens on the exit picked now")
      assert.deepEqual(await highlightOf(menu), { drawn: ["server:l-ams"], named: "server:l-ams" }, "the menu opens on Amsterdam, the exit picked now, and names it")
      await page.keyboard.type("Block")
      await until(async () => (await highlightOf(menu)).drawn[0] === "block", "the search highlights Block")
      assert.deepEqual(await highlightOf(menu), { drawn: ["block"], named: "block" }, "the search names Block")
      await page.keyboard.press("Enter")
      await until(() => slotWrites().length === 1, "Enter picks Block")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "block" })
    } finally {
      await close()
    }
  })

  test("17. Enter on the Exit menu's Clear search leaves the search naming the row it then highlights, the first, so a fresh Enter writes that row", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      const search = menu.locator("[cmdk-input]")
      await page.keyboard.type("Block")
      await until(async () => (await highlightOf(menu)).drawn[0] === "block", "the search highlights Block")
      await page.keyboard.press("Tab")
      assert.ok(await focused(menu.getByRole("button", { name: "Clear search" })), "one Tab from the search reaches Clear search")
      await page.keyboard.press("Enter")
      await until(async () => (await search.inputValue()) === "" && (await highlightOf(menu)).drawn[0] === "direct", "the emptied search highlights Direct")
      assert.ok(await focused(search), "the keys are back in the search")
      assert.deepEqual(await highlightOf(menu), { drawn: ["direct"], named: "direct" }, "the search names Direct")
      await page.keyboard.press("Enter")
      await until(() => slotWrites().length === 1, "a fresh Enter picks the named row")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "direct" })
    } finally {
      await close()
    }
  })

  const stability = (menu) => menu.locator('[cmdk-group-heading] button[aria-label="Stability"]').first()
  const stabilityCard = (page) => page.locator("[role=tooltip]").filter({ hasText: "Moderate" })
  /** Where the keys are: the rows the menu draws highlighted, the row the focused element names its active option, and what it is. */
  const keysOf = (page) => page.evaluate(() => {
    const el = document.activeElement
    const id = el.getAttribute("aria-activedescendant")
    return {
      drawn: [...document.querySelectorAll('[cmdk-item][aria-selected="true"]')].map((row) => row.getAttribute("data-value")),
      named: id ? (document.getElementById(id)?.getAttribute("data-value") ?? `no element ${id}`) : null,
      focus: el.hasAttribute("cmdk-input") ? "search" : el.hasAttribute("cmdk-list") ? "list" : el.hasAttribute("cmdk-root") ? "menu" : (el.getAttribute("aria-label") ?? el.textContent),
    }
  })
  /** Block typed, then Clear search with the keys on it, which empties the search and gives the keys back to it on Direct. */
  async function clearedFromBlock(page, menu) {
    await page.keyboard.type("Block")
    await until(async () => (await highlightOf(menu)).drawn[0] === "block", "the search highlights Block")
    await menu.getByRole("button", { name: "Clear search" }).focus()
    await page.keyboard.press("Enter")
    await until(async () => (await menu.locator("[cmdk-input]").inputValue()) === "" && (await highlightOf(menu)).drawn[0] === "direct", "the emptied search highlights Direct")
  }

  /** A press on what a menu holds that is no control, which picks nothing: on Direct after Clear search, let go over the search, as
   * a press that slid off; on a section's heading, let go over the search; and on the search's frame, around its field. */
  const pressesThatPickNothing = [
    ["Direct let go over the search, after Clear search", async (page, menu) => {
      await clearedFromBlock(page, menu)
      await menu.locator('[data-value="direct"]').hover()
      await page.mouse.down()
      await menu.locator("[cmdk-input]").hover()
      await page.mouse.up()
    }],
    ["the Sources heading let go over the search", async (page, menu) => {
      await menu.locator("[cmdk-group-heading]").getByText("Sources", { exact: true }).hover()
      await page.mouse.down()
      await menu.locator("[cmdk-input]").hover()
      await page.mouse.up()
    }],
    ["the search's frame", async (page, menu) => {
      await menu.locator("[data-slot=command-input-wrapper]").click({ position: { x: 2, y: 1 } })
    }],
  ]
  for (const engine of ENGINES) for (const [where, pressOn] of pressesThatPickNothing) {
    test(`17. a press on ${where} in the Exit menu, in ${engine}, writes nothing and leaves the keys where they were, naming the row drawn highlighted, so Enter writes that row`, async () => {
      daemon.set(onAmsterdam())
      const { page, close } = await open("", { engine })
      try {
        await tile(page, "EU").getByText("15 / 21 ms").waitFor()
        await page.getByRole("combobox", { name: "Exit of EU" }).click()
        const menu = page.getByRole("dialog")
        await menu.locator('[data-value="server:l-ams"]').waitFor()
        /* It opens on the exit picked now, which Enter would write again as nothing: Home takes the highlight to Direct first. */
        await until(async () => (await highlightOf(menu)).drawn[0] === "server:l-ams", "the menu opens on the exit picked now")
        await page.keyboard.press("Home")
        await until(async () => (await highlightOf(menu)).drawn[0] === "direct", "Home highlights Direct")
        await pressOn(page, menu)
        await page.waitForTimeout(300)
        assert.equal(slotWrites().length, 0, "the press writes nothing")
        const keys = await keysOf(page)
        await page.keyboard.press("Enter")
        await until(() => slotWrites().length === 1, "Enter picks a row")
        assert.deepEqual(daemon.slot("eu").exit, { kind: keys.named }, "Enter writes the row the focused element names")
        assert.deepEqual(keys, { drawn: ["direct"], named: "direct", focus: "search" }, "the keys stay in the search, which names the row drawn highlighted")
      } finally {
        await close()
      }
    })
  }

  /** A press on a control in a menu: a click on a section heading's Stability, after Clear search too, where cmdk's own name for its
   * option is Block, and a tap on it on a phone. */
  const pressesOnStability = [
    ["a click on the Sources heading's Stability", {}, (page, menu) => stability(menu).click()],
    ["a click on Stability after Clear search", {}, async (page, menu) => {
      await clearedFromBlock(page, menu)
      await stability(menu).click()
    }],
    ["a tap on Stability on a phone", { width: 390, touch: true }, (page, menu) => stability(menu).tap()],
  ]
  for (const engine of ENGINES) for (const [how, view, pressOn] of pressesOnStability) {
    test(`17. ${how} in the Exit menu, in ${engine}, opens its card and puts the keys on it, so Enter works the card and writes no Exit`, async () => {
      daemon.set(onAmsterdam())
      const { page, close } = await open("", { ...view, engine })
      try {
        await tile(page, "EU").getByText("15 / 21 ms").waitFor()
        await page.getByRole("combobox", { name: "Exit of EU" }).click()
        const menu = page.getByRole("dialog")
        await menu.locator('[data-value="server:l-ams"]').waitFor()
        await pressOn(page, menu)
        await stabilityCard(page).waitFor()
        /* A mouse at rest on Stability opens its card too, once it has rested 300 ms. */
        await page.waitForTimeout(400)
        const keys = await keysOf(page)
        const ring = await stability(menu).evaluate((el) => el.matches(":focus-visible"))
        await page.keyboard.press("Enter")
        await page.waitForTimeout(300)
        assert.equal(slotWrites().length, 0, "no slot write")
        assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-ams" }, "EU keeps its Exit")
        assert.equal(await stabilityCard(page).count(), 0, "Enter closes the card")
        assert.equal(await menu.isVisible(), true, "the menu stays open")
        assert.deepEqual(keys, { drawn: [], named: null, focus: "Stability" }, "the press puts the keys on Stability, the one thing that looks chosen")
        assert.equal(ring, false, "with no focus ring, as a press's own focus has none")
      } finally {
        await close()
      }
    })
  }

  /** Where a card stands against what opened it: the gap on the side it took, and how far its top is from the trigger's. */
  const besideOf = (page, trigger) => trigger.evaluate((el) => {
    const cards = [...document.querySelectorAll("[data-radix-popper-content-wrapper]")].filter((w) => !w.querySelector("[cmdk-list]") && w.offsetWidth > 0)
    const [t, c] = [el.getBoundingClientRect(), cards.at(-1).firstElementChild.getBoundingClientRect()]
    const side = c.left >= t.right - 1 ? "right" : c.right <= t.left + 1 ? "left" : "over"
    return { side, gap: Math.round(side === "right" ? c.left - t.right : t.left - c.right), top: Math.round(c.top - t.top) }
  })
  for (const width of [1280, 900]) {
    test(`17. at ${width} px a server row's Stability card peeks right beside its own Ping and Stability under a resting mouse, never across the menu, and a click there picks the row and leaves no card`, async () => {
      daemon.set(onAmsterdam())
      const { page, close } = await open("", { width })
      try {
        await tile(page, "EU").getByText("15 / 21 ms").waitFor()
        await page.getByRole("combobox", { name: "Exit of EU" }).click()
        const menu = page.getByRole("dialog")
        const bars = menu.locator('[data-value="server:l-par"] [data-slot=bars]')
        await bars.waitFor()
        /* The card's trigger: the row's Ping and Stability under one card. */
        const trigger = bars.locator("xpath=../..")
        const cards = () => page.locator("[data-radix-popper-content-wrapper]").filter({ hasNot: page.locator("[cmdk-list]") })
        await bars.scrollIntoViewIfNeeded()
        const b = await bars.boundingBox()
        await page.mouse.move(b.x + 2, b.y + 2)
        await page.mouse.move(b.x + 5, b.y + 4)
        await until(async () => (await cards().count()) === 1, "the pointer's card")
        const pointed = await besideOf(page, trigger)
        assert.notEqual(pointed.side, "over", `beside its trigger: ${JSON.stringify(pointed)}`)
        assert.ok(pointed.gap <= 8 && Math.abs(pointed.top) <= 2, `${width} px: the pointer's card ${JSON.stringify(pointed)} from its trigger`)
        if (width === 900) assert.ok(pointed.side === "left" || pointed.side === "right", `stays beside its trigger at 900px: ${pointed.side}`)
        await page.mouse.move(0, 0)
        await until(async () => (await cards().count()) === 0, "the card goes with the pointer")
        await page.mouse.move(b.x + 2, b.y + 2)
        await page.mouse.move(b.x + 5, b.y + 4)
        await until(async () => (await cards().count()) === 1, "the pointer's card again")
        await page.mouse.click(b.x + 5, b.y + 4)
        await until(() => slotWrites().length === 1, "the click picks the row")
        assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-par" })
        await menu.waitFor({ state: "hidden" })
        await page.waitForTimeout(400)
        assert.equal(await cards().count(), 0, "no card stays behind")
      } finally {
        await close()
      }
    })
  }

  test("17. the arrow keys open no server's card: ArrowDown four times, Up and End leave none open, and Enter picks the highlighted row", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      await menu.locator('[data-value="server:l-par"] [data-slot=bars]').waitFor()
      /* A mouse at rest over the list, which the keys scroll rows under. */
      const list = await menu.locator("[cmdk-list]").boundingBox()
      await page.mouse.move(list.x + list.width - 20, list.y + 40)
      const cards = () => page.locator("[data-radix-popper-content-wrapper]").filter({ hasNot: page.locator("[cmdk-list]") })
      await menu.locator("[cmdk-input]").focus()
      for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "End", "Home", "ArrowDown"]) {
        await page.keyboard.press(key)
        await page.waitForTimeout(120)
      }
      await page.waitForTimeout(500)
      assert.equal(await cards().count(), 0, "no server's card opens for the keys")
      const named = (await highlightOf(menu)).drawn[0]
      assert.ok(named && named !== "server:l-ams", `a row other than the current one is highlighted: ${named}`)
      await page.keyboard.press("Enter")
      await until(() => slotWrites().length === 1, "Enter picks the highlighted row")
      assert.equal(await cards().count(), 0)
    } finally {
      await close()
    }
  })

  for (const engine of ENGINES) test(`17. a click on a peeking option card's face, in ${engine}, closes it and picks nothing, the menu open`, async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("", { width: 1280, engine })
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      const bars = menu.locator('[data-value="server:l-par"] [data-slot=bars]')
      await bars.waitFor()
      const cards = () => page.locator("[data-radix-popper-content-wrapper]").filter({ hasNot: page.locator("[cmdk-list]") })
      await bars.scrollIntoViewIfNeeded()
      const b = await bars.boundingBox()
      await page.mouse.move(b.x + 2, b.y + 2)
      await page.mouse.move(b.x + 5, b.y + 4)
      await until(async () => (await cards().count()) === 1, "the pointer's card")
      const face = await cards().first().locator("> *").boundingBox()
      await page.mouse.move(face.x + face.width / 2, face.y + face.height / 2, { steps: 4 })
      await page.mouse.click(face.x + face.width / 2, face.y + face.height / 2)
      await until(async () => (await cards().count()) === 0, "the card closes")
      await page.waitForTimeout(300)
      assert.equal(slotWrites().length, 0, "no slot write")
      assert.equal(await menu.isVisible(), true, "the menu stays open")
    } finally {
      await close()
    }
  })

  for (const engine of ENGINES) test(`17. one Esc over a peeking option card, in ${engine}, closes both the card and the menu, writing nothing`, async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("", { width: 1280, engine })
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      const trigger = page.getByRole("combobox", { name: "Exit of EU" })
      await trigger.click()
      const menu = page.getByRole("dialog")
      const bars = menu.locator('[data-value="server:l-par"] [data-slot=bars]')
      await bars.waitFor()
      const cards = () => page.locator("[data-radix-popper-content-wrapper]").filter({ hasNot: page.locator("[cmdk-list]") })
      await bars.scrollIntoViewIfNeeded()
      const b = await bars.boundingBox()
      await page.mouse.move(b.x + 2, b.y + 2)
      await page.mouse.move(b.x + 5, b.y + 4)
      await until(async () => (await cards().count()) === 1, "the pointer's card")
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "hidden" })
      await until(async () => (await cards().count()) === 0, "the card closes with the menu")
      assert.equal(await trigger.getAttribute("aria-expanded"), "false")
      assert.equal(slotWrites().length, 0, "no slot write")
    } finally {
      await close()
    }
  })

  /** Home, a route with one rule, beside the board's servers. */
  const withHome = () => ({
    ...onAmsterdam(),
    ...library([manualList("us", "US streaming", "video.example\n")], [routeOf("home", "Home", { kind: "direct" }, [rule("r1", { kind: "block" }, { refs: [{ source: "us", slice: "" }] })])]),
  })
  for (const engine of ENGINES) test(`17. a route's rules open beside it once the keys rest on it, in ${engine}, and not as the menu opens on it, under the next key or for the mouse on its name`, async () => {
    daemon.set({ ...withHome(), slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "route", route: "home" } })]]) })
    const { page, close } = await open("", { engine })
    try {
      const trigger = page.getByRole("combobox", { name: "Exit of EU" })
      await trigger.click()
      const menu = page.getByRole("dialog")
      const cards = page.locator("[data-radix-popper-content-wrapper]").filter({ hasNot: page.locator("[cmdk-list]") })
      const lit = (value) => until(async () => (await highlightOf(menu)).drawn[0] === value, `the highlight on ${value}`)
      const pointAt = async (value) => {
        const box = await menu.locator(`[data-value="${value}"]`).boundingBox()
        await page.mouse.move(box.x + 60, box.y + 8)
        await page.mouse.move(box.x + 64, box.y + 9)
        await lit(value)
      }
      await lit("route:home")
      await page.waitForTimeout(600)
      assert.equal(await cards.count(), 0, "the menu opens with nothing over it")
      await page.keyboard.press("ArrowUp")
      await lit("block")
      await page.keyboard.press("ArrowDown")
      await until(async () => (await cards.count()) === 1, "its rules, the keys at rest")
      assert.equal(await cards.innerText(), "US streaming → Block\nEverything else → Direct")
      const [list, shown] = [await menu.locator("[cmdk-list]").boundingBox(), await cards.boundingBox()]
      assert.ok(shown.x >= list.x + list.width - 16 || shown.x + shown.width <= list.x + 16, "beside the list, not over it")
      await page.keyboard.press("ArrowDown")
      await until(async () => (await cards.count()) === 0, "gone with the highlight")
      await page.keyboard.press("ArrowUp")
      await until(async () => (await cards.count()) === 1, "and back with it")
      await pointAt("direct")
      await until(async () => (await cards.count()) === 0, "gone as the mouse takes another row")
      await pointAt("route:home")
      await page.waitForTimeout(600)
      assert.equal(await cards.count(), 0, "the mouse on its name opens none")
      await page.keyboard.press("ArrowUp")
      await page.keyboard.press("ArrowDown")
      await until(async () => (await cards.count()) === 1, "the keys again")
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "hidden" })
      await until(async () => (await cards.count()) === 0, "one Esc closes both")
      assert.equal(slotWrites().length, 0, "no slot write")
    } finally {
      await close()
    }
  })

  for (const [what, value, exit, shown, face] of [
    ["a server's Ping and Stability", "server:l-par", { kind: "server", server: "l-par" }, "Paris", (row) => row.locator("[data-slot=bars]")],
    ["a route's summary", "route:home", { kind: "route", route: "home" }, "Home", (row) => row.getByText("1 rule · else Direct")],
  ]) {
    test(`17. on a 390 px phone a tap on ${what} at an Exit row's right picks the row at once, opening no card, and a reload reads it back`, async () => {
      daemon.set(withHome())
      const { page, close } = await open("", { width: 390, height: 844, touch: true })
      try {
        await tile(page, "EU").getByText("15 / 21 ms").waitFor()
        await page.getByRole("combobox", { name: "Exit of EU" }).tap()
        const menu = page.getByRole("dialog")
        const row = menu.locator(`[data-value="${value}"]`)
        await row.waitFor()
        const target = face(row)
        await target.scrollIntoViewIfNeeded()
        const t = await target.boundingBox()
        const r = await row.boundingBox()
        assert.ok(t.x + t.width / 2 > r.x + r.width / 2, `${what} stands at the row's right`)
        await page.touchscreen.tap(t.x + t.width / 2, t.y + t.height / 2)
        await until(() => slotWrites().length === 1, "the tap picks the row")
        assert.deepEqual(daemon.slot("eu").exit, exit, "the write names the row")
        await menu.waitFor({ state: "hidden" })
        assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, "no card stays")
        await page.reload()
        await until(async () => (await page.getByRole("combobox", { name: "Exit of EU" }).innerText()).includes(shown), "the reload reads the new Exit back")
      } finally {
        await close()
      }
    })
  }

  for (const engine of ENGINES) {
    test(`17. a click on the Exit menu's Retry for the failed server list, in ${engine}, reads the list again and leaves the keys in the search, naming no row, so Enter writes no Exit`, async () => {
      daemon.set(onAmsterdam())
      const { page, close } = await open("", { engine })
      try {
        const menu = await menuOverFailedReread(page)
        const reads = requests("GET", "api/servers").length
        await menu.getByRole("alert").getByRole("button", { name: "Retry" }).click()
        await until(() => requests("GET", "api/servers").length > reads, "a click on Retry reads the server list again")
        await page.waitForTimeout(300)
        const keys = await keysOf(page)
        await page.keyboard.press("Enter")
        await page.waitForTimeout(400)
        assert.equal(slotWrites().length, 0, "no slot write")
        assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-ams" }, "EU keeps its Exit")
        assert.deepEqual(keys, { drawn: [], named: null, focus: "search" }, "the keys are in the search, which names no row, as none is drawn highlighted")
      } finally {
        await close()
      }
    })
  }

  test("17. Shift+Tab from the Exit menu's Clear search back to the search it left brings back its highlight, so Enter picks the one match", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      const search = menu.locator("[cmdk-input]")
      await page.keyboard.type("Block")
      await until(async () => (await menu.locator('[data-value="block"]').getAttribute("aria-selected")) === "true", "the search highlights Block")
      await page.keyboard.press("Tab")
      assert.ok(await focused(menu.getByRole("button", { name: "Clear search" })), "one Tab from the search reaches Clear search")
      await page.keyboard.press("Shift+Tab")
      assert.ok(await focused(search), "Shift+Tab is back in the search")
      assert.equal(await search.inputValue(), "Block", "which still holds Block")
      await page.keyboard.press("Enter")
      await until(() => slotWrites().length === 1, "Enter picks Block")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "block" })
    } finally {
      await close()
    }
  })

  test("17. Enter held on the Exit menu's Clear search empties the search once and its repeats pick nothing, while a fresh Enter in the search picks", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      const search = menu.locator("[cmdk-input]")
      await page.keyboard.type("Block")
      await page.keyboard.press("Tab")
      assert.ok(await focused(menu.getByRole("button", { name: "Clear search" })), "one Tab from the search reaches Clear search")
      await page.keyboard.down("Enter")
      await page.keyboard.down("Enter")
      await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      await page.waitForTimeout(300)
      assert.equal(slotWrites().length, 0, "no slot write")
      assert.equal(await menu.isVisible(), true, "the menu stays open")
      assert.equal(await search.inputValue(), "", "the search is empty")
      assert.ok(await focused(search), "the keys are back in the search")
      await page.keyboard.press("Enter")
      await until(() => slotWrites().length === 1, "a fresh Enter picks the highlighted option")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "direct" })
    } finally {
      await close()
    }
  })

  const withNothing = () => {
    const among = (values) => ({ not: false, values })
    daemon.set({ ...onAmsterdam(), groups: new Map([["none", groupView("none", 1, { name: "Nothing", members: { sources: among([]), countries: among(["ZZ"]), protocols: among([]), include: "", exclude: "", box: null } })]]) })
  }
  /** EU's Exit menu open with the focus on the empty group's Open link, as a press on it that slid off leaves it. */
  async function focusOnOpen(page) {
    await tile(page, "EU").getByText("15 / 21 ms").waitFor()
    await page.getByRole("combobox", { name: "Exit of EU" }).click()
    const menu = page.getByRole("dialog")
    const openLink = menu.locator('[data-value="group:none"]').getByRole("link", { name: "Open" })
    await openLink.focus()
    assert.ok(await focused(openLink), "the focus is on Open")
    return menu
  }

  test("17. Enter on a focused Open link in the Exit menu follows it once and picks nothing, whatever row the pointer highlights", async () => {
    withNothing()
    const { page, close } = await open("")
    try {
      await tile(page, "EU").getByText("15 / 21 ms").waitFor()
      await page.evaluate(() => {
        const push = history.pushState.bind(history)
        window.pushes = 0
        history.pushState = (...args) => { window.pushes++; return push(...args) }
      })
      const menu = await focusOnOpen(page)
      await menu.locator('[data-value="direct"]').hover()
      await page.keyboard.press("Enter")
      await page.waitForURL(/\/groups\/none$/)
      await page.waitForTimeout(300)
      assert.equal(await page.evaluate(() => window.pushes), 1, "one navigation")
      assert.equal(slotWrites().length, 0, "no slot write")
      assert.deepEqual(daemon.slot("eu").exit, { kind: "server", server: "l-ams" }, "EU keeps its Exit")
    } finally {
      await close()
    }
  })

  test("17. Home on a focused Open link in the Exit menu gives the keys back to the search and highlights the first option", async () => {
    withNothing()
    const { page, close } = await open("")
    try {
      const menu = await focusOnOpen(page)
      await page.keyboard.press("Home")
      assert.ok(await focused(menu.locator("[cmdk-input]")), "the keys are back in the search")
      assert.equal(await menu.locator('[cmdk-item][aria-selected="true"]').getAttribute("data-value"), "direct", "Direct is highlighted")
    } finally {
      await close()
    }
  })

  test("17. a Retry of the failed server list pressed from the keys keeps the keys in the Exit menu while it is out and once it lands", async () => {
    daemon.set({ ...onAmsterdam(), readFails: { "api/servers": 10 } })
    const { page, close } = await open("")
    try {
      const exit = page.getByRole("combobox", { name: "Exit of EU" })
      await exit.getByText("Server unavailable", { exact: true }).waitFor({ state: "attached" })
      await exit.click()
      const menu = page.getByRole("dialog")
      const retry = menu.getByRole("alert").getByRole("button", { name: "Retry" })
      await retry.waitFor()
      /* The menu's own readers retry the failed read as they mount. */
      await readsAnswered(page, "api/servers")
      for (let tabs = 0; tabs < 8 && !(await focused(retry)); tabs++) await page.keyboard.press("Tab")
      assert.ok(await focused(retry), "Tab reaches Retry")
      let release
      const held = new Promise((done) => { release = done })
      let out = false
      await page.route((url) => url.pathname.endsWith("/api/servers"), async (r) => { out = true; await held; await r.continue() })
      daemon.set({ readFails: {} })
      await page.keyboard.press("Enter")
      await until(() => out, "Retry's read is out")
      const search = menu.locator("[cmdk-input]")
      await until(() => focused(search), "the keys back in the search while Retry waits")
      release()
      await menu.locator('[data-value="server:l-ams"]').waitFor()
      assert.ok(await focused(search), "and once its read lands")
      await page.keyboard.press("ArrowDown")
      const picked = await menu.locator('[cmdk-item][aria-selected="true"]').getAttribute("data-value")
      assert.ok(picked === "direct" || picked === "block", `an arrow highlights an option (${picked})`)
      await page.keyboard.press("Enter")
      await until(() => slotWrites().length === 1, "Enter picks it")
      assert.deepEqual(daemon.slot("eu").exit, { kind: picked })
    } finally {
      await close()
    }
  })

  test("17. the Exit menu's failed-read line and its Retry are named for the server list, first failure or re-read, searched or not", async () => {
    const line = (menu) => menu.getByRole("group", { name: "Server list", exact: true })
    const named = async (menu, when) => {
      assert.equal((await line(menu).getByRole("alert").innerText()).replace(/\s+/g, " ").trim(), "HTTP 502 Retry", `${when}: the line is in the group named Server list`)
      assert.equal(await line(menu).getByRole("button", { name: "Retry", exact: true }).count(), 1, `${when}: and its Retry`)
    }
    daemon.set({ ...onAmsterdam(), readFails: { "api/servers": 10 } })
    let { page, close } = await open("")
    try {
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = page.getByRole("dialog")
      await menu.getByRole("alert").waitFor()
      await named(menu, "first failure")
      await page.keyboard.type("Berlin")
      await named(menu, "first failure, searched")
    } finally {
      await close()
    }
    daemon.set({ ...onAmsterdam(), readFails: {} });
    ({ page, close } = await open(""))
    try {
      const menu = await menuOverFailedReread(page)
      await named(menu, "re-read")
    } finally {
      await close()
    }
  })

  test("17. a failed re-read keeps the servers it had in the Exit menu's group named Servers, searched or not", async () => {
    daemon.set(onAmsterdam())
    const { page, close } = await open("")
    try {
      const menu = await menuOverFailedReread(page)
      const servers = menu.getByRole("group", { name: "Single servers · No failover Ping Stability", exact: true })
      assert.equal(await servers.locator('[data-value="server:l-ams"]').count(), 1, "Amsterdam is in the Servers group")
      assert.equal(await servers.getByRole("option").count(), await menu.locator('[data-value^="server:"]').count(), "every server is")
      await page.keyboard.type("Amsterdam")
      await page.waitForTimeout(300)
      assert.equal(await menu.getByRole("option").count(), 1, "the search leaves Amsterdam")
      assert.equal(await servers.getByRole("option").count(), 1, "in the Servers group")
    } finally {
      await close()
    }
  })

  test("17. a Retry of the failed server list out while the board mounts: the board shows the failed read, its Retry out, and its slots a dash until the Retry lands", async () => {
    daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "server", server: "l-ams" } })]]), readFails: { "api/servers": 10 } })
    const { page, close } = await open("servers")
    try {
      const retry = page.getByRole("main").getByRole("button", { name: "Retry" })
      await retry.waitFor()
      let release
      const held = new Promise((done) => { release = done })
      let out = false
      await page.route((url) => url.pathname.endsWith("/api/servers"), async (r) => { out = true; await held; await r.continue() })
      daemon.set({ readFails: {} })
      await retry.click()
      await until(() => out, "Retry's read is out")
      await nav(page).getByRole("link", { name: "Dashboard" }).click()
      const box = tile(page, "EU")
      await box.waitFor()
      await page.waitForTimeout(300)
      const failed = page.locator("[data-slot=main] [data-read-failed]")
      assert.equal(await failed.count(), 1, "the board shows the failed read")
      assert.equal(await failed.getByRole("button", { name: "Retry" }).getAttribute("aria-disabled"), "true", "its Retry waiting on the one out")
      const exit = page.getByRole("combobox", { name: "Exit of EU" })
      assert.equal(await exit.getByText("Server unavailable", { exact: true }).count(), 1, "the Exit's server a dash")
      assert.equal(await exit.locator("[data-slot=skeleton]").count(), 0, "and waits for nothing")
      assert.equal(await box.locator("[data-slot=slot-line]").getByText("Server unavailable", { exact: true }).count(), 1, "the line's too")
      assert.equal(await box.getByRole("status", { name: "Loading servers…" }).count(), 0, "never Loading servers…")
      release()
      await box.getByText("15 / 21 ms").waitFor()
      assert.equal(await failed.count(), 0, "a read that lands clears the failure")
    } finally {
      await close()
    }
  })

  test("coarse-pointer Exit menu avoids focusing search on open, yet hands off ArrowDown and typing", async () => {
    const { page, context, close } = await open("", { width: 390, height: 844, touch: true })
    try {
      const cdp = await context.newCDPSession(page)
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = opened(page)
      await menu.waitFor()
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-slot")), "popover-content", "focus lands on menu container on coarse pointer")
      await until(async () => (await highlightOf(menu)).drawn.length === 1, "the menu opens on the exit picked now")
      const current = (await highlightOf(menu)).drawn[0]
      await page.keyboard.press("ArrowDown")
      await until(async () => { const now = (await highlightOf(menu)).drawn[0]; return now !== undefined && now !== current }, "ArrowDown hands off from menu container to move highlight")
      /* The row the arrow reached may have its card open by the keys, which an Escape closes first. */
      const layers = page.locator("[data-radix-popper-content-wrapper]")
      if (await layers.count() > 1) {
        await page.keyboard.press("Escape")
        await until(async () => (await layers.count()) === 1, "Escape closes the row's card")
      }
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      await menu.waitFor()
      assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("data-slot")), "popover-content", "reopen still focuses menu container")
      await page.keyboard.type("fra")
      const search = menu.locator("[cmdk-input]")
      await until(async () => (await search.inputValue()) === "fra", "typing from container hands off into Search")
    } finally {
      await close()
    }
  })

  test("selected offline single server stays single-line with red dot on left, Offline in ping column, and check on right", async () => {
    const failed = daemon.catalogue().map((s) => (s.id === "l-par" ? { ...s, health: { ...s.health, verdict: "failed", current: true, incidents7d: 4 } } : s))
    daemon.set({
      catalogue: failed,
      slots: new Map([["eu", slotView("eu", 1, { name: "EU", exit: { kind: "server", server: "l-par" }, status: "failed", downReason: "confirmedDead" })]]),
    })
    const { page, close } = await open("")
    try {
      await page.getByRole("combobox", { name: "Exit of EU" }).click()
      const menu = opened(page)
      const paris = menu.locator('[cmdk-item][data-value="server:l-par"]')
      await paris.waitFor()
      assert.equal(await paris.getAttribute("data-current"), "true")
      assert.equal(await paris.evaluate((r) => getComputedStyle(r, "::before").content !== "none"), true, "selected row draws leading accent bar")
      assert.equal(await paris.locator("svg.lucide-check").count(), 0, "no trailing check icon")
      assert.equal(await paris.locator(".bg-destructive").count(), 1, "red status dot stays visible on the left when selected")
      assert.match(await paris.innerText(), /Paris[\s\S]*Offline/, "offline server shows Offline inline in the stats column")
      assert.equal(await paris.locator(".line-through").count(), 0, "no struck ping beside Offline in row (hover card keeps last ping)")
    } finally {
      await close()
    }
  })
})
