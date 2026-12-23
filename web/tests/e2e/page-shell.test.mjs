// The page end to end against the fake daemon: the list, Events, reads that wait or fail, an unreachable gateway and the Ink-Stays Rule.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { seedDemo } from "./demo-seed.mjs"
import { groupView, library, manualList, routeOf, rule as routeRule, source } from "./fake-daemon.mjs"
import {
  servePage, addMenu, draftGroup, reconnectOf, unreachable, unreachableSince, BASE, board, browser, card, daemon, headingOf, highlightOf, linesOf, nav, open, opened, openFilter, openHolding, phoneFaults, readoutOf,
  readsAnswered, refreshButton, requests, retryAtRest, rowOf, rule, saveBar, seedTroubled, shownWords, tile, toast, toneOf, underPointer, until, weekButton,
} from "./page-harness.mjs"

servePage()

test("two gateways with the same name are distinct in tabs, on the UniFi link and after navigation", async () => {
  const { page, context, close } = await open("")
  try {
    const second = await context.newPage()
    await second.goto(daemon.url.replace("127.0.0.1", "localhost") + "settings")
    for (const tab of [page, second]) {
      const site = `gateway (${new URL(tab.url()).host})`
      await until(async () => (await tab.title()).startsWith(site), "the site first in the tab")
      const link = tab.locator("header").getByRole("link", { name: /Open UniFi/ })
      assert.equal(await link.getAttribute("aria-description"), site)
      await link.focus()
      await tab.getByText(site, { exact: true }).waitFor()
    }
    await nav(page).getByRole("link", { name: "Settings" }).click()
    await until(async () => (await page.title()).includes("Settings"), "the new page in the tab")
    assert.notEqual(await page.title(), await second.title())
  } finally {
    await close()
  }
})

test("no page needs anything the policy it is served under refuses", async () => {
  seedDemo(daemon)
  const { page, context, close } = await open("")
  const refused = []
  await context.exposeBinding("refused", (_, what) => refused.push(what))
  await context.addInitScript(() => addEventListener("securitypolicyviolation", (e) => window.refused(`${e.violatedDirective} ${e.blockedURI}`)))
  try {
    for (const path of ["", "servers", "sources/acme", "groups/mine", "routes/household", "traffic", "events", "settings"]) {
      const answer = await page.goto(daemon.url + path)
      assert.match(answer.headers()["content-security-policy"], /script-src 'self';/)
      await until(async () => (await page.title()).startsWith("gateway"), `${path}: the state read`)
      await page.getByRole("heading", { level: 1 }).waitFor()
    }
    assert.deepEqual(refused, [])
  } finally {
    await close()
  }
})

test("a screen reader hears a card's lines after a name that isn't them, and once where the name says them", async () => {
  seedDemo(daemon)
  const { page, context, close } = await open("traffic")
  const cdp = await context.newCDPSession(page)
  /** A control's name and description, as the browser hands them to a screen reader. */
  const heard = async (control) => {
    await control.evaluate((el) => { window.asked = el })
    const { result } = await cdp.send("Runtime.evaluate", { expression: "window.asked" })
    const { nodes: [node] } = await cdp.send("Accessibility.getPartialAXTree", { objectId: result.objectId, fetchRelatives: false })
    return [node.name.value, node.description?.value ?? ""]
  }
  const button = (name, at = page) => at.getByRole("button", { name, exact: true })
  try {
    assert.deepEqual(await heard(button("What’s recorded")), ["What’s recorded", "New connections only. Records for up to 10 minutes."])
    await page.goto(daemon.url + "routes/household")
    assert.deepEqual(await heard(button("Everything else")), ["Everything else", "Traffic that no rule above matches"])
    await page.goto(daemon.url + "rulesets")
    await button("Add", page.getByRole("main")).click()
    assert.match((await heard(button("Formats & limits"))).join(" | "), /^Formats & limits \| Limit 250,000 entries per ruleset\. Formats Plain, .*\. Bundles geosite\.dat, /)
    await page.goto(daemon.url + "servers")
    assert.deepEqual(await heard(button("Ping")), ["Ping", "p50 Median latency. p95 95th percentile"])
    assert.match((await heard(button("Stability"))).join(" | "), /^Stability \| 4 of 4: High\. /)
    const pill = page.locator("tbody button").filter({ has: page.locator("[data-slot=bars]") }).first()
    assert.equal((await heard(pill))[1], "", "its name says its lines")
  } finally {
    await close()
  }
})

test("a popover says its name, a menu its current choice, a list what a search leaves of it, and no two controls of a list share a name", async () => {
  seedDemo(daemon)
  const { page, close } = await open("")
  const opened = async (press, name) => {
    await press.click()
    await page.getByRole("dialog", { name, exact: true }).waitFor()
  }
  const shut = async () => {
    await page.keyboard.press("Escape")
    await page.locator("[data-slot=popover-content]").waitFor({ state: "detached" })
  }
  const button = (name, at = page) => at.getByRole("button", { name, exact: true })
  try {
    const exit = page.getByRole("combobox", { name: /^Exit of / }).first()
    await opened(exit, await exit.getAttribute("aria-label"))
    assert.deepEqual(await page.locator("[cmdk-item][aria-current]").evaluateAll((all) => all.map((el) => [el.getAttribute("aria-current"), el.hasAttribute("data-current")])), [["true", true]], "one current choice")
    await shut()

    await page.goto(daemon.url + "servers")
    const [filter, search, count] = [button("Filter"), page.getByRole("textbox", { name: "Search servers" }), page.locator("[data-slot=filter-controls] > [role=status]")]
    const all = Number.parseInt(await count.innerText())
    await search.fill("frankfurt")
    await until(async () => new RegExp(`^\\d of ${all} servers$`).test(await count.innerText()), "what the search leaves")
    await search.fill("")
    await opened(button("Filter servers by Status"), "Filter servers by Status")
    await page.getByRole("dialog").getByRole("checkbox").first().click()
    await shut()
    await opened(button("Edit Status filter"), "Status filter")
    await shut()
    await opened(filter, "Filter")
    await shut()
    const tests = await page.locator("[data-slot=server-test] button").evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")))
    assert.ok(tests.length > 1 && new Set(tests).size === tests.length && tests.every((name) => /^Test ./.test(name)), tests.join(", "))

    await page.goto(daemon.url + "traffic")
    const group = page.getByRole("group", { name: "Filters" })
    assert.deepEqual([await button("Filter", group).count(), await button("Record", group).count(), await button("Record").count()], [1, 0, 1], "what acts on the rows is no filter")
    await opened(filter, "Filter")
    for (const name of ["Client", "Connection"]) {
      await page.getByRole("tab", { name, exact: true }).click()
      await page.getByRole("tabpanel", { name, exact: true }).waitFor()
      assert.deepEqual(await page.getByRole("tab", { selected: true }).allInnerTexts(), [name])
    }
    await shut()

    await page.goto(daemon.url + "routes/household")
    await opened(page.locator("[data-part=matches]").first(), "Add to rule 1")
    await shut()

    await page.goto(daemon.url + "events")
    const toggles = page.locator("[data-slot=row-press]")
    await toggles.first().waitFor()
    for (const name of await toggles.evaluateAll((all) => all.map((el) => el.getAttribute("aria-label")))) assert.match(name, /, .*\d\d:\d\d$/, "a reason and its time")
  } finally {
    await close()
  }
})

/** A moment `ms` before now, but never before today's midnight, so the time a row shows is the bare clock and never a date: two hours
 * ago at 01:00 would be yesterday's. */
const today = (ms) => new Date(Math.max(Date.now() - ms, new Date().setHours(0, 0, 0, 0))).toISOString()

/** How a row's time is named: how long ago, then its clock. */
const AGO = /^(\S+ ago|just now), /

/** Where each element stands on screen, rounded to the pixel, by a name for it. */
const boxesOf = async (named) => Object.fromEntries(await Promise.all(Object.entries(named).map(async ([name, locator]) => {
  const box = await locator.boundingBox()
  assert.ok(box, `${name} is on screen`)
  return [name, [box.x, box.y, box.width, box.height].map(Math.round).join(",")]
})))

describe("the list", () => {
  test("17. every row in the list, Add among them, spans the list with 8 px at its left and its right, from Dashboard to Settings, whether or not the list scrolls, whatever the scrollbar, at 360, 768 and 1280 px", async () => {
    const many = new Map(Array.from({ length: 30 }, (_, i) => [`s${i}`, { ...source(1), id: `s${i}`, name: `Source ${i}`, stored: 0 }]))
    for (const [width, bar] of [[360, "a floating scrollbar"], [768, "a mouse's scrollbar"], [1280, "a mouse's scrollbar"]]) {
      const seen = []
      for (const [list, seed] of [["short", null], ["scrolling", many]]) {
        const label = `${list}, ${bar}`
        daemon.reset()
        if (seed) daemon.set({ sources: seed })
        const { page, close } = await open("", { width })
        try {
          /* A mouse's scrollbar takes room, where this browser's own floats over the list. */
          if (bar === "a mouse's scrollbar") await page.addStyleTag({ content: "::-webkit-scrollbar { width: 15px } ::-webkit-scrollbar-thumb { background: gray }" })
          if (width === 360) await page.getByRole("button", { name: "Menu" }).click()
          await nav(page).getByRole("link", { name: /All servers/ }).waitFor()
          const viewport = nav(page).locator("[data-slot=scroll-area-viewport]")
          assert.equal(await viewport.evaluate((el) => el.scrollHeight > el.clientHeight), seed !== null, `the ${label} list ${seed ? "scrolls" : "fits"} at ${width} px`)
          await viewport.hover()
          await until(async () => (await nav(page).locator("[data-slot=scroll-area-scrollbar]").count()) === (seed ? 1 : 0), `a scrollbar over the ${label} list ${seed ? "shows" : "doesn't show"} at ${width} px`)
          const entries = await nav(page).locator("a[data-slot=item], button:text-is('Add')").evaluateAll((els) => els.map((el) => {
            const [box, frame] = [el.getBoundingClientRect(), el.closest("nav").getBoundingClientRect()]
            return `${el.textContent.trim().split(/\d/)[0].trim()} ${Math.round(box.left - frame.left)}..${Math.round(box.right - frame.left)} ${Math.round(box.left - frame.left)}|${Math.round(frame.right - box.right)}`
          }))
          assert.ok(entries.some((e) => e.startsWith("Add ")), "Add is measured")
          for (const entry of entries) assert.ok(entry.endsWith(" 8|8"), `8 px at both sides at ${width} px, ${label}: ${entry}`)
          const spans = new Set(entries.map((e) => e.split(" ").at(-2)))
          assert.equal(spans.size, 1, `one width at ${width} px, ${label}: ${entries.join(", ")}`)
          seen.push(...spans)
        } finally {
          await close()
        }
      }
      assert.equal(new Set(seen).size, 1, `a scrolling list keeps the width of one that fits at ${width} px with ${bar}: ${seen.join(" vs ")}`)
    }
  })
})

describe("the list folded away", () => {
  test("17. on a phone the Menu button carries the list's worst dot, and Menu opens without auto-scrolling to offline entries", async () => {
    seedTroubled()
    const { page, close } = await open("", { width: 360 })
    try {
      const menu = page.getByRole("button", { name: "Menu" })
      await until(async () => (await menu.locator("span.bg-destructive").count()) === 1, "the Menu button's dot is red")
      assert.equal(await menu.getAttribute("aria-description"), "Items in the menu have errors")
      await menu.click()
      const viewport = nav(page).locator("[data-slot=scroll-area-viewport]")
      await nav(page).getByRole("link", { name: /^All servers/ }).waitFor()
      assert.equal(await viewport.evaluate((el) => el.scrollTop), 0, "the list stays at the top without auto-jumping to offline items")
    } finally {
      await close()
    }
  })

  test("on a phone the drawer opens with focus on the current page's link and returns focus to Menu on Escape", async () => {
    const { page, close } = await open("servers", { width: 390, height: 844, touch: true })
    try {
      const menu = page.getByRole("button", { name: "Menu" })
      await menu.click()
      await nav(page).getByRole("link", { name: /All servers/ }).waitFor()
      await until(async () => page.evaluate(() => document.activeElement?.getAttribute("aria-current") === "page"), "drawer opens focused on current page link")
      await page.keyboard.press("Escape")
      await until(async () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Menu"), "Escape returns focus to Menu")
    } finally {
      await close()
    }
  })
})

describe("the phone's top bar", () => {
  /** What the top bar holds, left to right: each control's or mark's box, and the title's. */
  const headerParts = (page) => page.locator("header").evaluate((header) => [...header.querySelectorAll(":scope > button, :scope > h1, :scope > span > *")]
    .map((el) => getComputedStyle(el).display === "contents" ? el.firstElementChild : el)
    .filter((el) => el && el.getClientRects().length > 0)
    .map((el) => { const r = el.getBoundingClientRect(); return { name: el.getAttribute("aria-label") ?? el.textContent.trim(), left: r.left, right: r.right } }))

  test("on a phone in English and Russian, with UniFi's and the WAN's marks up, the top bar holds Menu first and every control side by side on the screen, and nothing else navigates at rest", async () => {
    daemon.set({ wan: "down", unifiTrouble: "keyRefused" })
    for (const locale of ["en-US", "ru-RU"]) {
      for (const width of [320, 360, 390]) {
        const { page, close } = await open("", { width, height: 700, touch: true, locale })
        try {
          await page.locator("header [data-slot=wan-cue]").waitFor()
          await page.locator("header [data-slot=unifi-cue]").waitFor()
          const parts = await headerParts(page)
          const at = `${locale} at ${width} px`
          assert.equal(parts.length, 7, `${at}: Menu, the title, UniFi's and the WAN's marks, language, theme and UniFi: ${JSON.stringify(parts)}`)
          assert.equal(parts[0].name, locale === "en-US" ? "Menu" : "Меню", `${at}: Menu stands first`)
          for (const [a, b] of parts.slice(0, -1).map((p, i) => [p, parts[i + 1]])) assert.ok(a.right <= b.left + 0.5, `${at}: ${a.name} and ${b.name} don't overlap`)
          assert.ok(parts[0].left >= 0 && parts.at(-1).right <= width, `${at}: the top bar stays on the screen`)
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${at}: nothing past the screen's edge`)
          assert.equal(await page.getByRole("navigation").count(), 0, `${at}: the list waits in Menu, no other bar of links stands`)
        } finally {
          await close()
        }
      }
    }
    const { page, close } = await open("", { width: 1280 })
    try {
      await nav(page).waitFor()
      assert.equal(await page.getByRole("button", { name: "Menu" }).count(), 0, "beside the sidebar there is no Menu")
    } finally {
      await close()
    }
  })

  test("on a phone Menu says its sheet is open, a link in it opens its page and closes it, and its Close gives the keys back to Menu", async () => {
    const { page, close } = await open("", { width: 390, height: 844, touch: true })
    try {
      const menu = page.getByRole("button", { name: "Menu" })
      assert.equal(await menu.getAttribute("aria-expanded"), "false")
      await menu.tap()
      await nav(page).getByRole("link", { name: /^Events/ }).waitFor()
      assert.equal(await page.locator("header button[aria-label=Menu]").getAttribute("aria-expanded"), "true", "Menu says its sheet is open")
      await nav(page).getByRole("link", { name: /^Events/ }).tap()
      await until(async () => new URL(page.url()).pathname === `${BASE}events`, "Events in the sheet opens its page")
      await nav(page).waitFor({ state: "hidden" })
      assert.equal(await page.locator("header h1").innerText(), "Events")
      assert.equal(await menu.getAttribute("aria-expanded"), "false", "Menu says its sheet is shut")
      await menu.tap()
      await page.getByRole("dialog").getByRole("button", { name: "Close", exact: true }).click()
      await nav(page).waitFor({ state: "hidden" })
      await until(async () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Menu"), "Close gives the keys back to Menu")
    } finally {
      await close()
    }
  })

  test("on a phone nothing stands over a toast or a draft's bar at the screen's bottom", async () => {
    /** Whether a press at the middle of what `locator` finds lands on it, and it is all on the screen. */
    const clear = (locator) => locator.evaluate((el) => {
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return r.top >= 0 && r.bottom <= innerHeight && hit !== null && el.contains(hit)
    })
    {
      const { page, close } = await open("sources/aurora", { width: 390, height: 844, touch: true })
      try {
        await page.locator("[data-slot=source-heading]").locator("button[aria-label^='Rename ']").click()
        await page.getByLabel("Name of Aurora").fill("Mine")
        let theirs = false
        await page.route("**/api/sources/aurora", async (r) => {
          if (r.request().method() === "PUT" && !theirs) {
            theirs = true
            daemon.renameSource("aurora", "Theirs")
          }
          await r.continue()
        })
        await page.keyboard.press("Enter")
        const said = toast(page, "changed to")
        await said.waitFor()
        for (const width of [320, 390, 700]) {
          await page.setViewportSize({ width, height: 844 })
          await until(() => clear(said), `the toast is in sight and on top at ${width} px`)
        }
      } finally {
        await close()
      }
    }
    const { page, close } = await open("servers", { width: 390, height: 844, touch: true })
    try {
      await page.getByRole("button", { name: "Menu" }).tap()
      await draftGroup(page)
      await saveBar(page).getByRole("button", { name: "Create", exact: true }).waitFor()
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 })
        await until(() => clear(saveBar(page)), `the draft's bar is in sight and on top at ${width} px`)
      }
    } finally {
      await close()
    }
  })
})

describe("cards on a phone", () => {
  test("on a phone a card centres under its trigger with at least 16 px clear on each side", async () => {
    seedTroubled()
    daemon.set({ wan: "down" })
    const { page, close } = await open("sources/steady", { width: 390 })
    try {
      const under = async (trigger) => {
        const [t, c] = [await trigger.boundingBox(), await card(page).locator(":scope > *").boundingBox()]
        assert.ok(c.y >= t.y + t.height, "under it, never over it")
        const x = Math.max(16, Math.min(t.x + (t.width - c.width) / 2, 390 - 16 - c.width))
        assert.ok(Math.abs(c.x - x) <= 1, `card at ${c.x}, expected ${x}`)
      }
      const mark = page.locator("th button:has([data-slot=dotted])").first()
      await mark.click()
      await card(page).getByRole("link", { name: /Support/ }).waitFor()
      await under(mark)
      await page.keyboard.press("Escape")
      const globe = page.locator("header").getByRole("button", { name: "WAN down" })
      await globe.click()
      await until(async () => (await card(page).innerText().catch(() => "")).includes("WAN"), "the globe's card")
      await under(globe)
    } finally {
      await close()
    }
  })
})

describe("an unreachable gateway", () => {
  test("17. stopping the daemon draws the banner under the top bar within 10 s with since when and Reconnect, dims what the page shows, moves nothing in the top bar or the list, and the banner goes once the reads after its start land", async () => {
    /* A WAN that is up has no mark, so the WAN is down for its globe to be seen dimmed. */
    daemon.set({ wan: "down" })
    const { page, close } = await open("")
    try {
      await tile(page, "EU").waitFor()
      const mark = unreachable(page)
      const looks = (selectors) => page.evaluate((selectors) => selectors.map((selector) => {
        const el = document.querySelector(selector)
        const r = el.getBoundingClientRect()
        let opacity = 1
        for (let n = el; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity)
        return { box: [r.x, r.y, r.width, r.height].join(), opacity }
      }), selectors)
      const SHOWN = ['header button[aria-label="WAN down"]', "nav[aria-label=Main]", "[data-scroller] [data-slot=connections]"]
      const before = await looks(SHOWN)
      assert.equal(await mark.count(), 0, "no banner while connected")
      assert.deepEqual(before.map((l) => l.opacity), [1, 1, 1], "nothing dimmed while connected")
      daemon.stop()
      const clock = () => new Date().toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
      const early = clock()
      await mark.waitFor({ timeout: 10_000 })
      const said = await unreachableSince(page)
      assert.ok([early, clock()].map((t) => `Gateway unreachable since ${t}`).includes(said), said)
      await reconnectOf(page).waitFor()
      assert.equal(await page.locator('header [aria-label^="Gateway unreachable"]').count(), 0, "no mark of it in the top bar")
      const header = await page.locator("[data-slot=main] > header").boundingBox()
      const banner = await mark.boundingBox()
      assert.equal(Math.round(banner.y), Math.round(header.y + header.height), "the banner straight under the top bar")
      await until(async () => (await looks(SHOWN)).every((l) => l.opacity === 0.5), "the WAN globe, the list and the page dimmed")
      assert.deepEqual((await looks(SHOWN.slice(0, 2))).map((l) => l.box), before.slice(0, 2).map((l) => l.box), "nothing in the top bar or the list moved")
      assert.equal((await looks(["[data-slot=connection-banner]"]))[0].opacity, 1, "the banner itself at full strength")

      daemon.set({ readDelay: { "api/state": 1500 } })
      const restarted = daemon.log().length
      const stateRead = () => daemon.log().slice(restarted).find((r) => r.path === BASE + "api/state" && r.status !== 502)
      daemon.start()
      await until(stateRead, "the reads after the start asked", 20_000)
      daemon.stop()
      await until(() => stateRead().status === 200, "the read asked before the second stop landed")
      await page.waitForTimeout(300)
      assert.equal(await mark.count(), 1, "a read landing after a second drop leaves the banner")
      assert.equal(await unreachableSince(page), said, "a read landing after a second drop leaves the page disconnected since the first")

      daemon.start()
      await until(() => daemon.sseClients() > 0, "the stream back again", 20_000)
      assert.equal(await mark.count(), 1, "still drawn while the reads after the start are out")
      await mark.waitFor({ state: "detached", timeout: 5000 })
      assert.deepEqual((await looks(SHOWN)).map((l) => l.opacity), [1, 1, 1], "nothing dimmed once connected")
    } finally {
      await close()
    }
  })

  test("17. Reconnect tries the feed at once: pressed while the gateway is still down it spins and the banner stays since its first time, and pressed once it is back the banner goes long before the feed's own next try, the page current", async () => {
    const { page, close } = await open("", { clock: true })
    try {
      await tile(page, "EU").waitFor()
      const stopped = daemon.log().length
      const tries = () => daemon.log().slice(stopped).filter((r) => r.path === BASE + "api/events").length
      daemon.stop()
      await unreachable(page).waitFor({ timeout: 10_000 })
      const said = await unreachableSince(page)
      /* Four failed tries in, at once and then 1, 2 and 4 s apart, the feed's own next one is 8 s off: the page's clock runs on
       * a second at a time until the fourth. */
      await until(async () => {
        if (tries() >= 4) return true
        await page.clock.runFor(1000)
      }, "the feed's fourth try")
      const reconnect = reconnectOf(page)
      await reconnect.click()
      await until(async () => (await reconnect.getAttribute("aria-busy")) === "true", "Reconnect spins while its try is out", 2000).catch(() => {})
      await until(async () => (await reconnect.getAttribute("aria-busy")) === null, "and stops once the try is lost")
      assert.equal(await unreachableSince(page), said, "still unreachable since the first drop")
      daemon.renameSlot("eu", "Europe")
      daemon.start()
      const pressed = Date.now()
      await reconnect.click()
      await unreachable(page).waitFor({ state: "detached", timeout: 5000 })
      assert.ok(Date.now() - pressed < 5000, "gone before the feed's own next try")
      await tile(page, "Europe").waitFor()
      assert.equal(await page.locator("[data-stale]").count(), 0, "the page no longer dimmed")
    } finally {
      daemon.start()
      await close()
    }
  })

  test("17. while the gateway is unreachable a failed read's card and its Retry stay at full strength, and what the page shows around them dims", async () => {
    daemon.set({ readFails: { "api/servers": Infinity } })
    const { page, close } = await open("servers")
    try {
      const failed = page.locator("[data-slot=main] [data-read-failed]")
      await failed.getByRole("button", { name: "Retry" }).waitFor()
      daemon.stop()
      await unreachable(page).waitFor({ timeout: 10_000 })
      const strength = (locator) => locator.evaluate((el) => { let o = 1; for (let n = el; n; n = n.parentElement) o *= Number(getComputedStyle(n).opacity); return o })
      await until(async () => (await strength(page.getByRole("button", { name: "Filter", exact: true }))) === 0.5, "the toolbar dimmed")
      assert.equal(await strength(failed), 1, "the failed read's words at full strength")
      /* Its Retry is at half strength only while a read of its own is out. */
      await until(async () => (await strength(failed.getByRole("button", { name: "Retry" }))) === 1, "and its Retry, once no read is out")
    } finally {
      daemon.start()
      await close()
    }
  })

  test("17. with the stream back and every read answering 502, the banner stays with its first time, and the next state read that lands clears it", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").waitFor()
      const mark = unreachable(page)
      daemon.stop()
      await mark.waitFor({ timeout: 10_000 })
      const said = await unreachableSince(page)

      const READS = ["api/session", "api/state", "api/servers", "api/switches", "api/replaced", "api/settings", "api/update"]
      daemon.set({ readFails: Object.fromEntries(READS.map((path) => [path, Infinity])) })
      const restarted = daemon.log().length
      const failedStateReads = () => daemon.log().slice(restarted).filter((r) => r.path === BASE + "api/state" && r.status === 502).length
      daemon.start()
      await until(() => daemon.sseClients() > 0, "the stream back", 20_000)
      await until(() => failedStateReads() >= 1, "the state read after the start answered 502, with no retry of its own")
      await page.waitForTimeout(500)
      assert.equal(await mark.count(), 1, "a failed state read leaves the banner")
      assert.equal(await unreachableSince(page), said, "a failed state read leaves the page disconnected since the first")

      daemon.set({ readFails: {} })
      daemon.renameSlot("eu", "EU")
      await mark.waitFor({ state: "detached", timeout: 5000 })
    } finally {
      await close()
    }
  })

  test("17. a stream dropped by 401 switches the banner to Session expired with Sign in, stops retrying, and reconnects once focus returns with a valid session", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").waitFor()
      let expired = false
      let eventTries = 0
      await page.route("**/api/session", (route) => (expired
        ? route.fulfill({ status: 401, contentType: "application/json", body: '{"code":"UNAUTHORIZED"}' })
        : route.continue().catch(() => {})))
      await page.route("**/api/events", (route) => {
        if (!expired) return route.continue().catch(() => {})
        eventTries++
        return route.fulfill({ status: 401, contentType: "application/json", body: '{"code":"UNAUTHORIZED"}' })
      })
      expired = true
      daemon.stop()
      daemon.start()
      const mark = unreachable(page)
      await mark.getByText("Session expired", { exact: true }).waitFor({ timeout: 10_000 })
      await mark.getByRole("button", { name: "Sign in", exact: true }).waitFor()
      const triesAfterAuth = eventTries
      await page.waitForTimeout(1500)
      assert.equal(eventTries, triesAfterAuth, "signed-out page stops hammering api/events")

      expired = false
      daemon.renameSlot("eu", "Back")
      await page.evaluate(() => window.dispatchEvent(new Event("focus")))
      await mark.waitFor({ state: "detached", timeout: 10_000 })
      await tile(page, "Back").waitFor()
    } finally {
      daemon.start()
      await close()
    }
  })

  test("17. a read answered 401 with the stream still up shows Session expired, and the page shown again with the session back clears it over that same stream, every read it failed asked again", async () => {
    const { page, close } = await open("servers")
    try {
      await rowOf(page, "Frankfurt").waitFor()
      await until(() => daemon.sseClients() > 0, "the stream open")
      const streams = requests("GET", "api/events").length
      let expired = true
      await page.route(/\/api\/(?!events)/, (route) => (expired
        ? route.fulfill({ status: 401, contentType: "application/json", body: '{"code":"UNAUTHORIZED"}' })
        : route.continue().catch(() => {})))
      daemon.renameSlot("eu", "Europe")
      const mark = unreachable(page)
      await mark.getByText("Session expired", { exact: true }).waitFor()
      await page.evaluate(() => window.dispatchEvent(new Event("focus")))
      await page.waitForTimeout(300)
      assert.equal(await mark.count(), 1, "still signed out while the session is")

      expired = false
      await page.evaluate(() => window.dispatchEvent(new Event("focus")))
      await mark.waitFor({ state: "detached" })
      await nav(page).getByRole("link", { name: "Dashboard" }).click()
      await tile(page, "Europe").waitFor()
      assert.equal(await page.locator("[data-stale], [data-read-failed]").count(), 0, "nothing dimmed or failed is left")
      assert.equal(requests("GET", "api/events").length, streams, "the stream never dropped")
    } finally {
      await close()
    }
  })

  test("17. a stream that never opens is given up after 10 s, and Reconnect replaces one still opening at once", async () => {
    const { page, close } = await open("", { clock: true })
    try {
      await tile(page, "EU").waitFor()
      await until(() => daemon.sseClients() > 0, "the stream open")
      let tries = 0
      let hangs = true
      await page.route("**/api/events", (route) => {
        tries++
        if (!hangs) return route.continue().catch(() => {})
      })
      daemon.dropEvents()
      await until(() => tries === 1, "the try at once after the drop, which hangs")
      await unreachable(page).waitFor()
      await page.clock.runFor(6000)
      assert.equal(tries, 1, "left to open for 10 s")
      await page.clock.runFor(5000)
      await until(() => tries === 2, "the next try, a second after the first was given up")
      daemon.renameSlot("eu", "Europe")
      hangs = false
      await reconnectOf(page).click()
      await until(() => tries === 3, "Reconnect's own try, with the second still opening")
      await unreachable(page).waitFor({ state: "detached" })
      await tile(page, "Europe").waitFor()
      assert.equal(daemon.sseClients(), 1)
    } finally {
      await close()
    }
  })

  test("17. a change made after the page's first read and before its stream opens is read once the stream opens", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").waitFor()
      const { promise: held, resolve: release } = Promise.withResolvers()
      await page.route("**/api/events", async (route) => {
        await held
        await route.continue().catch(() => {})
      })
      await page.reload()
      await tile(page, "EU").waitFor()
      daemon.renameSlot("eu", "Europe")
      await page.waitForTimeout(300)
      assert.equal(await tile(page, "EU").count(), 1, "no stream to hear of it over yet")
      release()
      await tile(page, "Europe").waitFor()
      assert.equal(await unreachable(page).count(), 0, "a first open is no reconnect")
    } finally {
      await close()
    }
  })

  test("17. keepalives hold a quiet stream, and one that goes silent is replaced after 40 s, the page catching up", async () => {
    daemon.set({ keepaliveMs: 100 })
    const { page, close } = await open("", { clock: true })
    try {
      await tile(page, "EU").waitFor()
      await until(() => daemon.sseClients() > 0, "the stream open")
      const streams = () => requests("GET", "api/events").length
      const before = streams()
      for (let i = 0; i < 4; i++) {
        await page.waitForTimeout(400)
        await page.clock.runFor(30_000)
      }
      assert.equal(streams(), before, "two minutes of keepalives keep the stream")

      daemon.set({ keepaliveMs: 3_600_000 })
      await page.waitForTimeout(400)
      daemon.changeSlot("eu", { name: "Europe" }, { announce: false })
      await page.clock.runFor(36_000)
      assert.equal(streams(), before, "silent for less than two missed keepalives")
      await page.clock.runFor(5000)
      await until(() => streams() === before + 1, "a new stream after 40 s of silence")
      await tile(page, "Europe").waitFor()
      assert.equal(await unreachable(page).count(), 0, "back within the wait on a lost feed")
    } finally {
      await close()
    }
  })

  test("17. changes that come faster than the state answers never keep it from landing, and the last of them shows", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").waitFor()
      daemon.set({ readDelay: { "api/state": 700 } })
      const asked = requests("GET", "api/state").length
      let changes = 0
      const change = setInterval(() => daemon.renameSlot("eu", `Europe ${++changes}`), 200)
      try {
        await board(page).getByRole("group", { name: /^Europe \d+$/ }).waitFor()
        await until(() => changes >= 15, "three seconds of changes")
      } finally {
        clearInterval(change)
      }
      await tile(page, `Europe ${changes}`).waitFor()
      const reads = requests("GET", "api/state").length - asked
      assert.ok(reads <= 8, `one read after another, not one a change: ${reads} for ${changes}`)
    } finally {
      await close()
    }
  })

  test("17. a feed dropped and back at once, as a phone's page shown again finds it, never shows the banner or dims the page, and catches up", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").waitFor()
      await until(() => daemon.sseClients() > 0, "the stream open")
      const drawn = []
      await page.exposeFunction("bannerDrawn", () => drawn.push(Date.now()))
      await page.evaluate(() => new MutationObserver(() => {
        if (document.querySelector("[data-slot=connection-banner], [data-stale]")) window.bannerDrawn()
      }).observe(document.body, { childList: true, subtree: true, attributes: true }))
      daemon.set({ eventsFail: 1 })
      daemon.dropEvents()
      daemon.renameSlot("eu", "Europe")
      await tile(page, "Europe").waitFor()
      await page.waitForTimeout(3000)
      assert.deepEqual(drawn, [], "no banner and nothing dimmed while the feed came back within its wait")
    } finally {
      await close()
    }
  })

  test("17. the page shown again tries a feed that is down at once, not after its wait, and leaves an open one be", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").waitFor()
      const tries = () => daemon.log().filter((r) => r.path === BASE + "api/events").length
      const before = tries()
      await page.evaluate(() => window.dispatchEvent(new Event("focus")))
      await page.waitForTimeout(500)
      assert.equal(tries(), before, "focus leaves an open feed be")
      daemon.stop()
      await unreachable(page).waitFor({ timeout: 10_000 })
      /* Tries at once, 1 s and 3 s after the drop put the next 4 s after the third. */
      await until(() => tries() >= before + 4, "the feed's own tries", 10_000)
      daemon.renameSlot("eu", "Europe")
      daemon.start()
      const shown = Date.now()
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
      await unreachable(page).waitFor({ state: "detached", timeout: 5000 })
      assert.ok(Date.now() - shown < 3000, "back long before the feed's own next try")
      await tile(page, "Europe").waitFor()
    } finally {
      daemon.start()
      await close()
    }
  })

  test("17. a first state read asked before the stream dropped and answered after it is back clears no banner: the page reads the state again and shows the change made meanwhile", async () => {
    const { page, close } = await open("")
    try {
      await tile(page, "EU").waitFor()
      let release
      const held = new Promise((r) => { release = r })
      let first = true
      await page.route("**/api/state", async (route) => {
        if (!first) return route.continue().catch(() => {})
        first = false
        const response = await route.fetch()
        await held
        await route.fulfill({ response }).catch(() => {})
      })
      const asked = daemon.log().length
      const stateReads = () => daemon.log().slice(asked).filter((r) => r.method === "GET" && r.path === BASE + "api/state")
      await page.reload({ waitUntil: "commit" })
      await until(() => stateReads().length === 1 && daemon.sseClients() > 0, "the first state read answered by the daemon, held, and the stream open")
      const mark = unreachable(page)
      /* Failing at once, 1 s and 3 s after the drop, the feed is still down when the page's wait on it ends. */
      daemon.set({ eventsFail: 3 })
      daemon.dropEvents()
      await mark.waitFor({ timeout: 10_000 })
      daemon.renameSlot("eu", "Europe")
      await until(() => daemon.sseClients() > 0, "the stream back", 20_000)
      release()
      await tile(page, "Europe").waitFor()
      assert.ok(stateReads().length >= 2, "the state read again after the stream came back")
      await mark.waitFor({ state: "detached", timeout: 5000 })
    } finally {
      await close()
    }
  })
})

describe("storage that takes no write", () => {
  const banner = (page) => page.locator("[data-slot=storage-banner]")

  test("the shell says since when and what is paused, in each language, while the page works on, and goes once the storage takes writes", async () => {
    const since = today(2 * 3600_000)
    for (const [locale, waits, said, saved] of [
      ["en-US", " Settings changes are paused. Traffic and failover keep running.", { readOnly: "Gateway storage read-only since", full: "Gateway storage full since", failing: "Gateway storage not writable since" }, "Gateway storage not writable"],
      ["ru-RU", " Изменение настроек приостановлено. Трафик и автопереключение работают.", { readOnly: "Хранилище шлюза только для чтения с", full: "Хранилище шлюза заполнено с", failing: "Хранилище шлюза недоступно для записи с" }, "Хранилище шлюза недоступно для записи"],
    ]) {
      const { page, close } = await open("settings", { width: 390, locale })
      try {
        await page.getByRole("radiogroup").first().waitFor()
        assert.equal(await banner(page).count(), 0)
        for (const [kind, words] of Object.entries(said)) {
          daemon.changeStorage({ kind, since })
          await until(async () => (await banner(page).innerText().catch(() => "")).startsWith(words), `${locale}: ${kind}`)
          const text = await banner(page).innerText()
          assert.ok(text.endsWith(`.${waits}`), text)
          assert.match(text.slice(words.length, -waits.length - 1), /^ \d{1,2}:\d{2}( [AP]M)?$/, "since when, on today's clock")
          assert.equal(await banner(page).getAttribute("role"), "status")
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390, "it wraps on a phone")
        }
        await page.getByRole("radio", { name: /^90/ }).first().click()
        await page.locator("button[data-control=settings]").click()
        await toast(page, saved.charAt(0).toLowerCase() + saved.slice(1)).waitFor()
        daemon.changeStorage(null)
        await banner(page).waitFor({ state: "detached" })
      } finally {
        await close()
      }
    }
  })

  test("the storage's banner and the unreachable gateway's stand whole on a 320 px phone, their words wrapping clear of Reconnect, in each language", async () => {
    for (const locale of ["en-US", "ru-RU"]) {
      daemon.reset()
      daemon.start()
      daemon.changeStorage({ kind: "failing", since: today(3600_000) })
      const { page, close } = await open("events", { width: 320, locale, touch: true })
      const whole = async (strip) => {
        const at = await strip.evaluate((el) => {
          const words = document.createRange()
          words.selectNodeContents(el.querySelector(":scope > span"))
          const [box, mark, ink, button] = [el, el.querySelector("svg"), words, el.querySelector("button")].map((part) => part?.getBoundingClientRect())
          return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, mark: mark.right, ink: { left: ink.left, right: ink.right, top: ink.top, bottom: ink.bottom }, button: button && { left: button.left, right: button.right } }
        })
        const said = `${locale}: ${JSON.stringify(at)}`
        assert.deepEqual([at.left, at.right], [0, 320], said)
        assert.ok(at.mark <= at.ink.left && at.ink.right <= (at.button?.left ?? at.right - 15), said)
        assert.ok(at.top <= at.ink.top && at.ink.bottom <= at.bottom, said)
        if (at.button) assert.ok(at.button.right <= at.right - 15, said)
        assert.deepEqual(await phoneFaults(page), { overlaps: [], sideways: [] }, locale)
      }
      try {
        await banner(page).waitFor()
        await whole(banner(page))
        daemon.stop()
        await unreachable(page).waitFor({ timeout: 15_000 })
        await whole(unreachable(page))
      } finally {
        await close()
      }
    }
  })

  test("while the gateway is unreachable its own banner stands alone, and the storage's is back with it", async () => {
    daemon.set({ storageFault: { kind: "full", since: today(3600_000) } })
    const { page, close } = await open("")
    try {
      await banner(page).waitFor()
      await daemon.stop()
      await unreachable(page).waitFor({ timeout: 15_000 })
      assert.equal(await banner(page).count(), 0)
      await daemon.start()
      await reconnectOf(page).click()
      await unreachable(page).waitFor({ state: "detached" })
      await banner(page).waitFor()
    } finally {
      await close()
    }
  })
})

describe("waiting, a failed read and an empty list", () => {
  test("3. a week's place is 100 px in every form: a young week's strip stands in the skeleton's place, and nothing in the heading moves as it waits, lands or fails", async () => {
    seedTroubled()
    const parts = (page) => {
      const heading = headingOf(page)
      return { name: heading.getByText("Unlimited", { exact: true }).first(), refresh: refreshButton(page), settings: heading.getByRole("button", { name: "Settings for Unlimited" }), week: heading.getByText("7d", { exact: true }) }
    }
    const placeOf = async (locator) => { const b = await locator.boundingBox(); return { x: Math.round(b.x), width: Math.round(b.width) } }
    {
      const { page, release, close } = await openHolding("sources/unlimited", "api/analytics", { width: 1280 })
      try {
        const reading = headingOf(page).getByRole("status", { name: "Loading history…" })
        await reading.waitFor()
        const before = await boxesOf(parts(page))
        const waiting = await placeOf(reading.locator("[data-slot=skeleton]"))
        assert.equal(waiting.width, 100, "the waiting form's place is the strip's 100 px")
        await release()
        await weekButton(page).waitFor()
        assert.deepEqual(await placeOf(weekButton(page).locator("[data-slot=week-strip]")), waiting, "a young week's strip stands in the same 100 px, its days before it was added bare")
        assert.deepEqual(await boxesOf(parts(page)), before, "nothing in the heading moves as it lands")
      } finally {
        await close()
      }
    }
    daemon.set({ analyticsFails: true })
    const { page, close } = await open("sources/unlimited", { width: 1280 })
    try {
      const dash = headingOf(page).getByText("Week unavailable", { exact: true }).locator("..")
      await dash.waitFor()
      assert.equal((await placeOf(dash)).width, 100, "a week that failed keeps the place")
    } finally {
      await close()
    }
  })

  test("3. what arrives moves nothing: a source's heading when its week lands, the server table when its list lands, and a server's details when its week is read again", async () => {
    seedTroubled()
    {
      const { page, release, close } = await openHolding("sources/steady", "api/analytics")
      try {
        const heading = headingOf(page)
        const reading = heading.getByRole("status", { name: "Loading history…" })
        await reading.waitFor()
        const parts = () => ({
          name: heading.getByText("Steady", { exact: true }).first(), expiry: heading.getByRole("button", { name: /^Expires in/ }),
          refresh: refreshButton(page), settings: heading.getByRole("button", { name: "Settings for Steady" }), week: heading.getByText("7d", { exact: true }),
          announcement: heading.getByText(/^Maintenance on Sunday/),
        })
        const before = await boxesOf(parts())
        const strip = (await reading.locator("[data-slot=skeleton]").boundingBox()).x
        await release()
        await weekButton(page).waitFor()
        assert.deepEqual(await boxesOf(parts()), before, "the heading stays where it stood")
        assert.equal(Math.round((await weekButton(page).locator("[data-slot=week-strip]").boundingBox()).x), Math.round(strip), "the strip starts where its skeleton did")
      } finally {
        await close()
      }
    }
    {
      const { page, release, close } = await openHolding("servers", "api/servers")
      try {
        const pending = page.locator("[data-slot=pending-row]")
        await pending.first().waitFor()
        const frame = () => ({
          search: page.getByRole("textbox", { name: "Search servers" }), filter: page.getByRole("button", { name: "Filter", exact: true }),
          ...Object.fromEntries(["Name", "Source", "Protocol", "Stability"].map((name) => [name, page.locator("thead th").filter({ hasText: name })])),
        })
        const before = await boxesOf(frame())
        const firstRow = Math.round((await pending.first().boundingBox()).y)
        await release()
        await page.locator("tbody tr:not([data-slot=pending-row])").first().waitFor()
        assert.equal(await pending.count(), 0)
        assert.deepEqual(await boxesOf(frame()), before, "the toolbar and the header stay where they stood")
        assert.equal(Math.round((await page.locator("tbody tr").first().boundingBox()).y), firstRow, "the first row stands where its Pending row did")
      } finally {
        await close()
      }
    }
    daemon.set({ analyticsFails: true })
    const { page, close } = await open("sources/steady")
    try {
      await rowOf(page, "Amsterdam").getByRole("button", { name: "Amsterdam", exact: true }).focus()
      await page.keyboard.press("Enter")
      const dialog = page.getByRole("dialog", { name: "Amsterdam" })
      const retry = dialog.getByRole("button", { name: "Retry" })
      await retry.waitFor()
      /* The dialog's opening zoom ends first. */
      await page.waitForTimeout(400)
      const frame = dialog.locator("[data-slot=chart-frame]")
      assert.equal((await frame.getByRole("alert").innerText()).replace(/\s+/g, " ").trim(), "HTTP 502 Retry", "the read's reason in its fewest words, with Retry, in the chart's frame")
      const [inner, outer] = [await frame.getByRole("alert").boundingBox(), await frame.boundingBox()]
      assert.ok(Math.abs(inner.x + inner.width / 2 - (outer.x + 56 + (outer.width - 56) / 2)) < 2, "on a centred line in the frame")
      assert.equal(await readoutOf(dialog), "7d", "a week not read brings no count: its keys' line is held unseen over the frame")
      const parts = () => ({ dialog, chart: dialog.locator("[data-slot=chart-frame], [data-slot=chart]").first(), ping: dialog.getByText("Ping p50 / p95", { exact: true }) })
      const before = await boxesOf(parts())
      let answer
      await page.route((url) => url.pathname.startsWith(BASE + "api/analytics"), (route) => { answer = route })
      daemon.set({ analyticsFails: false })
      await retry.click()
      await until(async () => (await retry.getAttribute("aria-busy")) === "true", "Retry is Pending while it is out")
      assert.deepEqual(await boxesOf(parts()), before, "the failed form stays while the retry is out")
      await until(() => answer, "the retry's read")
      await answer.fallback()
      await retry.waitFor({ state: "detached" })
      assert.deepEqual(await boxesOf(parts()), before, "the week that lands takes the failed form's place, at its size")
    } finally {
      await close()
    }
  })

  test("3. a server's details open on their week's failed read though the clock was set back while it was out", async () => {
    daemon.set({ analyticsFails: true })
    const { page, close } = await open("servers", { clock: true })
    try {
      const name = rowOf(page, "Frankfurt").getByRole("button", { name: "Frankfurt", exact: true })
      await name.waitFor()
      let asked
      await page.route((url) => url.pathname.startsWith(BASE + "api/analytics"), (route) => { asked = route })
      await name.focus()
      await page.keyboard.press("Enter")
      await until(() => asked, "the details' read of the week")
      await page.clock.setSystemTime(await page.evaluate(() => Date.now() - 1000))
      await asked.fallback()
      await page.getByRole("dialog", { name: "Frankfurt" }).getByRole("button", { name: "Retry" }).waitFor()
    } finally {
      await close()
    }
  })

  test("3. a second server's details open on its own week's failed read, though the first's, closed, was still out when it was asked for", async () => {
    const { page, close } = await open("servers")
    try {
      const nameOf = (server) => rowOf(page, server).getByRole("button", { name: server, exact: true })
      await nameOf("Frankfurt").waitFor()
      await nameOf("Frankfurt").focus()
      await page.keyboard.press("Enter")
      const frankfurt = page.getByRole("dialog", { name: "Frankfurt" })
      await frankfurt.waitFor()
      await page.keyboard.press("Escape")
      await frankfurt.waitFor({ state: "detached" })
      await page.waitForTimeout(2500)
      let held
      await page.route((url) => url.pathname.startsWith(BASE + "api/analytics"), (route) => {
        const lineage = new URL(route.request().url()).searchParams.get("lineage")
        if (lineage === "l-par") return route.fulfill({ status: 502, contentType: "text/html", body: "<h1>502 Bad Gateway</h1>" })
        held = route
      })
      await nameOf("Frankfurt").focus()
      await page.keyboard.press("Enter")
      await until(() => held, "Frankfurt's week asked for again, and held")
      await page.keyboard.press("Escape")
      await frankfurt.waitFor({ state: "detached" })
      await nameOf("Paris").focus()
      await page.keyboard.press("Enter")
      await page.getByRole("dialog", { name: "Paris" }).getByRole("button", { name: "Retry" }).waitFor({ timeout: 5000 })
      await held.fallback()
    } finally {
      await close()
    }
  })

  test("3. Settings shows the last failure of its read, though it came while Settings wasn't open, and its fix with it", async () => {
    daemon.set({ readFails: { "api/settings": Infinity } })
    const { page, close } = await open("settings")
    try {
      const main = page.getByRole("main")
      await retryAtRest(main)
      await nav(page).getByRole("link", { name: "Dashboard" }).click()
      await tile(page, "EU").waitFor()
      const reads = () => requests("GET", "api/settings")
      const before = reads().length
      daemon.set({ readFails: {} })
      daemon.changeSettings({ unread: true })
      await until(() => reads().length === before + 1 && reads().every((r) => r.status !== 0), "a read of settings the page can't read")
      let release
      const held = new Promise((done) => { release = done })
      let out = false
      await page.route("**/api/settings", async (r) => { out = true; await held; await r.continue() })
      daemon.changeSettings({ unread: true })
      await until(() => out, "the next read of settings is out")
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await main.getByRole("button", { name: "Reload" }).waitFor()
      assert.equal(await main.getByText("HTTP 502").count(), 0, "not the failure before it")
      assert.equal(await main.getByText("Page out of date").count(), 1, "the last failure's words")
      release()
    } finally {
      await close()
    }
  })

  test("4. a read with no answer becomes the failed form at 10 s, in the muted mark and words, and its Retry reads again; offline, a read fails at once", async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark", locale: "en-US" })
    try {
      await context.clock.install()
      const page = await context.newPage()
      let asked = 0
      let answering = false
      await page.route((url) => url.pathname === BASE + "api/switches", (route) => {
        asked++
        if (answering) return route.fallback()
      })
      const started = Date.now()
      await page.goto(daemon.url + "events")
      await page.getByRole("list", { name: "Loading events" }).waitFor()
      /* The feed's opening reads settings again. Landing past the jump, it would still be fresh when Settings opens below. */
      await until(() => requests("GET", "api/settings").length >= 2, "the feed's read of settings")
      await readsAnswered(page, "api/settings")
      await page.clock.fastForward(9_000 - (Date.now() - started))
      await page.waitForTimeout(200)
      assert.equal(await page.getByRole("alert").count(), 0, "waiting under 10 s is Pending")
      await page.clock.fastForward(1_000)
      const failed = page.getByRole("alert")
      await failed.waitFor({ timeout: 2_000 })
      assert.equal((await failed.innerText()).replace(/\s+/g, " ").trim(), "Timeout Retry")
      assert.equal(await toneOf(failed.getByText("Timeout")), "muted", "no red")
      assert.equal(await failed.locator("svg.lucide-circle-x").count(), 1, "the muted mark")
      assert.equal(asked, 1, "no automatic retry")
      answering = true
      await failed.getByRole("button", { name: "Retry" }).click()
      await page.locator("[data-slot=empty]").getByText("No events yet", { exact: true }).waitFor()
      assert.equal(asked, 2, "Retry read again")
      await context.setOffline(true)
      /* Settings is read since the page opened, as the write path keeps it, so its page reads it again when it opens. */
      const read = page.waitForEvent("requestfailed", { predicate: (r) => r.url().endsWith("api/settings"), timeout: 3_000 })
      await nav(page).getByRole("link", { name: "Settings" }).click()
      await read
      assert.equal(await page.getByRole("radiogroup", { name: "Retention" }).count(), 1, "offline, the read fails at once and isn't parked, and what the page had stays")
    } finally {
      await context.close()
    }
  })

  test("6. an emptied list has one compact form: a search's No match clears the search alone and keeps the chips; in a popover it has no button and its footer Clear hides while the search holds text", async () => {
    const { page, close } = await open("servers")
    try {
      const filter = await openFilter(page, "Country")
      await filter.getByRole("option", { name: /Germany/ }).click()
      await page.keyboard.press("Escape")
      await page.getByRole("textbox", { name: "Search servers" }).fill("zzzz")
      const line = page.locator("[data-slot=table-line]")
      await line.getByText("No servers match", { exact: true }).waitFor()
      await line.getByRole("button", { name: "Clear" }).click()
      await page.locator("tbody tr").first().waitFor()
      await page.getByRole("button", { name: "Edit Country filter" }).waitFor()
      const popover = await openFilter(page, "Country")
      await popover.getByRole("combobox", { name: "Search country" }).fill("0000")
      await popover.getByText("No match", { exact: true }).waitFor()
      assert.equal(await popover.getByRole("button", { name: "Clear filter", exact: true }).count(), 0, "no Clear filter under No match")
      await popover.getByRole("button", { name: "Clear search" }).click()
      await popover.getByRole("button", { name: "Clear filter", exact: true }).waitFor()
      assert.equal(await popover.getByRole("option", { name: /Germany/ }).getAttribute("aria-checked"), "true", "the pick stays")
    } finally {
      await close()
    }
  })

  test("6. Enter on a filter's Clear search empties the search and Enter on its footer Clear unpicks its values, and neither ticks the highlighted value", async () => {
    const { page, close } = await open("servers")
    try {
      const popover = await openFilter(page, "Country")
      const germany = popover.getByRole("option", { name: /Germany/ })
      await germany.click()
      const focused = (l) => l.evaluate((e) => e === document.activeElement)
      const search = popover.getByRole("combobox", { name: "Search country" })
      await search.fill("Ger")
      await search.focus()
      await page.keyboard.press("Tab")
      assert.ok(await focused(popover.getByRole("button", { name: "Clear search" })), "Tab from the search reaches Clear search")
      await page.keyboard.press("Enter")
      await until(async () => (await search.inputValue()) === "", "Enter empties the search")
      assert.ok(await focused(search), "the keys are back in the search")
      assert.equal(await germany.getAttribute("aria-checked"), "true", "the pick stays")
      const clear = popover.getByRole("button", { name: "Clear filter", exact: true })
      for (let i = 0; i < 4 && !(await focused(clear)); i++) await page.keyboard.press("Tab")
      assert.ok(await focused(clear), "Tab reaches the footer's Clear")
      await page.keyboard.press("Enter")
      await clear.waitFor({ state: "detached" })
      assert.equal(await popover.locator('[cmdk-item][aria-checked="true"]').count(), 0, "Enter on Clear unpicks every value and ticks none")
    } finally {
      await close()
    }
  })

  test("6. an arrow up from a filter's footer Clear, below every value, gives the keys back to the search, which highlights the last value and names it its active option", async () => {
    const { page, close } = await open("servers")
    try {
      const popover = await openFilter(page, "Country")
      await popover.getByRole("option", { name: /Germany/ }).click()
      const focused = (l) => l.evaluate((e) => e === document.activeElement)
      const search = popover.getByRole("combobox", { name: "Search country" })
      const clear = popover.getByRole("button", { name: "Clear filter", exact: true })
      await search.focus()
      for (let i = 0; i < 4 && !(await focused(clear)); i++) await page.keyboard.press("Tab")
      assert.ok(await focused(clear), "Tab reaches the footer's Clear")
      await page.keyboard.press("ArrowUp")
      assert.ok(await focused(search), "the keys are back in the search")
      const last = popover.locator('[cmdk-item]:not([aria-disabled="true"])').last()
      assert.equal(await last.getAttribute("aria-selected"), "true", "the last value is highlighted")
      assert.equal(await search.getAttribute("aria-activedescendant"), await last.getAttribute("id"), "the search names it its active option")
    } finally {
      await close()
    }
  })

  test("6. an arrow down from a filter's footer Clear, below every value, gives the keys back to the search with no value highlighted or named, so Enter ticks none", async () => {
    const { page, close } = await open("servers")
    try {
      const popover = await openFilter(page, "Country")
      const germany = popover.getByRole("option", { name: /Germany/ })
      await germany.click()
      const focused = (l) => l.evaluate((e) => e === document.activeElement)
      const search = popover.getByRole("combobox", { name: "Search country" })
      const clear = popover.getByRole("button", { name: "Clear filter", exact: true })
      await search.focus()
      await page.keyboard.press("Home")
      const first = await popover.locator('[cmdk-item]:not([aria-disabled="true"])').first().getAttribute("data-value")
      assert.deepEqual(await highlightOf(popover), { drawn: [first], named: first }, "Home highlights and names the first value")
      for (let i = 0; i < 4 && !(await focused(clear)); i++) await page.keyboard.press("Tab")
      assert.ok(await focused(clear), "Tab reaches the footer's Clear")
      await page.keyboard.press("ArrowDown")
      assert.ok(await focused(search), "the keys are back in the search")
      assert.deepEqual(await highlightOf(popover), { drawn: [], named: null }, "no value is highlighted or named")
      await page.keyboard.press("Enter")
      await page.waitForTimeout(300)
      assert.deepEqual(await popover.locator('[cmdk-item][aria-checked="true"]').evaluateAll((rows) => rows.map((r) => r.getAttribute("data-value"))),
        [await germany.getAttribute("data-value")], "Enter ticks no value, and Germany stays the one ticked")
    } finally {
      await close()
    }
  })
})

const eventFilter = (page) => page.getByRole("button", { name: "Filter", exact: true })
async function eventTypes(page) {
  await eventFilter(page).click()
  await opened(page).getByRole("tab", { name: "Event type" }).click()
  return opened(page)
}

describe("Events", () => {
  const at = today(2 * 3600e3)
  const event = (id, reason, evidence) => ({
    id, owner: { kind: "slot", slot: "eu" }, slots: ["eu"], intent: 1, from: { kind: "up", server: "l-ams" }, to: { kind: "up", server: "l-fra" }, reason, requestedAt: at, appliedAt: at, evidence,
  })
  const probe = { server: "l-ams", kind: "activeProbe", verdict: "failed", target: "gstatic-204", round: 1, at, pingMs: null, newConnectionMs: null }

  test("17. a switch with no signals has no chevron and doesn't open, and the slot's name is its link to the board", async () => {
    daemon.set({ switches: [event("s1", "exitChanged", []), event("s2", "failureMove", [probe])] })
    const { page, close } = await open("events")
    try {
      const row = (words) => page.locator("li").filter({ hasText: words })
      await row("Exit changed").waitFor()
      assert.equal(await row("Exit changed").getByRole("button", { name: "Exit changed" }).count(), 0, "nothing to open")
      assert.equal(await row("Exit changed").getByRole("button").count(), 1, "its one button, its time, whose card is the full clock")
      assert.equal(await row("Exit changed").locator("svg.lucide-chevron-down").count(), 0, "no chevron")
      assert.doesNotMatch(await page.locator("ol").innerText(), /No signals/)
      await row("Exit changed").click()
      assert.equal(await page.getByRole("columnheader", { name: "Server" }).count(), 0, "a click opens nothing")
      assert.equal(await row("Server failed").locator("svg.lucide-chevron-down").count(), 1)
      const slot = row("Exit changed").getByRole("link", { name: "EU", exact: true })
      assert.equal(new URL(await slot.evaluate((a) => a.href)).pathname.replace(/^\/proxy\/?/, "/"), "/", "the slot leads to the board")
      const openableSlot = row("Server failed").getByRole("link", { name: "EU", exact: true })
      assert.equal(await openableSlot.count(), 1, "an openable row links its moved connection directly in line 1")
      assert.equal(new URL(await openableSlot.evaluate((a) => a.href)).pathname.replace(/^\/proxy\/?/, "/"), "/", "clicking it leads to the board")
      await row("Server failed").getByRole("button", { name: "Server failed" }).click()
      await page.getByRole("columnheader", { name: "Server" }).waitFor()
      assert.equal(await row("Server failed").getByRole("link", { name: "EU", exact: true }).count(), 1, "expanding does not duplicate moved connection links")
    } finally {
      await close()
    }
  })

  test("17. a switch of several slots reads its reason beside its mark and names every slot it moved", async () => {
    const eu = daemon.slot("eu")
    daemon.set({
      slots: new Map([["eu", eu], ["home", { ...eu, id: "home", name: "Home" }]]),
      switches: [{ ...event("s1", "exitChanged", []), owner: { kind: "group", group: "all-aurora" }, slots: ["eu", "home"] }, event("s2", "failureMove", [probe])],
    })
    const { page, close } = await open("events")
    try {
      const row = page.locator("li").filter({ hasText: "Exit changed" })
      await row.locator("[data-slot=use-run]").waitFor()
      assert.equal(await shownWords(row.locator("[data-slot=use-run]")), "EU · Home · All Aurora")
      const [run, last] = [await row.locator("[data-slot=use-run]").boundingBox(), await row.locator("[data-inline-item]").last().boundingBox()]
      assert.ok(run.x + run.width - last.x - last.width < 5, "it takes no more room than its links")
      assert.equal(await row.locator(".text-muted-foreground svg.lucide-circle").count(), 1, "the muted circle Exit changed has")
      assert.equal(await page.locator("li").filter({ hasText: "Server failed" }).getByText("EU", { exact: true }).count(), 1, "a slot's own move names it alone")
    } finally {
      await close()
    }
  })

  test("17. a server a refresh kept across a changed connection reads Server replaced, its source, and its names, and nothing under them", async () => {
    const at = new Date(Date.now() - 3600e3).toISOString()
    daemon.set({ replaced: [{ source: "aurora", server: "l-fra", label: "Frankfurt", previousLabel: "Frankfurt old", at }, { source: "aurora", server: "l-ams", label: "Amsterdam", previousLabel: "Amsterdam", at }] })
    const { page, close } = await open("events")
    try {
      const rows = page.locator("li").filter({ hasText: "Server replaced" })
      await rows.first().waitFor()
      assert.deepEqual((await rows.allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim()), ["Server replaced Aurora Frankfurt old Frankfurt 1h ago", "Server replaced Aurora Amsterdam 1h ago"])
    } finally {
      await close()
    }
  })

  test("17. while the server list is unread a move's servers are Pending in their shape, a flag's place and a name's, never Unknown server", async () => {
    daemon.set({ switches: [event("s1", "failureMove", [probe])] })
    const { page, release, close } = await openHolding("events", "api/servers")
    try {
      const row = page.locator("li").filter({ hasText: "Server failed" })
      await row.waitFor()
      assert.equal(await row.getByRole("status", { name: "Loading servers…" }).count(), 2, "from and to, each in its shape")
      assert.equal(await row.locator("[data-slot=skeleton]").count(), 4, "a flag's place and a name's for each")
      assert.doesNotMatch(await page.locator("main").innerText(), /Unknown server/)
      await release()
      await row.getByText("Amsterdam").waitFor()
      assert.equal(await row.getByRole("status", { name: "Loading servers…" }).count(), 0)
    } finally {
      await close()
    }
  })

  test("17. once the server list's read has failed a move's servers are a quiet dash each, heard as unavailable, with no card of their own, never Unknown server", async () => {
    daemon.set({ switches: [event("s1", "failureMove", [probe])], readFails: { "api/servers": 10 } })
    for (const width of [1280, 390]) {
      const { page, close } = await open("events", { width })
      try {
        const row = page.locator("li").filter({ hasText: "Server failed" })
        const dashes = row.getByText("Server unavailable", { exact: true })
        await until(async () => (await dashes.count()) === 2, `${width} px: from and to, each the dash`)
        assert.doesNotMatch(await page.locator("main").innerText(), /Unknown server/)
        assert.equal(await row.getByRole("button", { name: /^Server: / }).count(), 0, `${width} px: no failed mark's button`)
        assert.equal(await toneOf(dashes.first().locator("..")), "muted", `${width} px: muted`)
      } finally {
        await close()
      }
    }
  })

  test("a short screen keeps event types scrollable and closes the popover when Filter scrolls away", async () => {
    daemon.set({ switches: Array.from({ length: 15 }, (_, i) => event(`s${i}`, "failureMove", [probe])) })
    const { page, close } = await open("events", { width: 360, height: 300 })
    try {
      const menu = await eventTypes(page)
      const list = menu.locator("[cmdk-list]")
      await menu.evaluate((el) => Promise.allSettled(el.getAnimations().map((a) => a.finished)))
      const box = await menu.boundingBox()
      assert.ok(box.x >= 16 && box.x + box.width <= 344 && box.y >= 15 && box.y + box.height <= 285, JSON.stringify(box))
      await menu.locator("[cmdk-input]").press("End")
      await until(() => list.evaluate((el) => el.scrollTop > 0), "End scrolls the choices")
      await page.locator("[data-scroller]").evaluate((el) => { el.scrollTop = el.scrollHeight })
      await menu.waitFor({ state: "detached" })
    } finally { await close() }
  })

  test("17. event type marks keep their colour at rest and under the pointer and keyboard", async () => {
    daemon.set({ switches: [event("s1", "exitChanged", []), event("s2", "failureMove", [probe])] })
    const { page, close } = await open("events")
    try {
      const menu = await eventTypes(page)
      const option = menu.getByRole("option", { name: /Server failed/ })
      const mark = option.locator("[data-facet] svg")
      await mark.waitFor()
      assert.equal(await toneOf(mark), "bad", "at rest")
      await option.hover()
      const selected = async () => (await option.getAttribute("aria-selected")) === "true"
      await until(selected, "highlighted under the pointer")
      assert.equal(await toneOf(mark), "bad", "under the pointer")
      await page.mouse.move(0, 0)
      const input = menu.locator("[cmdk-input]")
      await input.press("End")
      await until(async () => !(await selected()), "the end of the list")
      await input.press("Home")
      await until(selected, "the first event type in use")
      assert.equal(await toneOf(mark), "bad", "under the keyboard")
    } finally {
      await close()
    }
  })

  test("17. evidence groups probes by server with a trigger strip, Picked badge, per-round card details, and responsive hidden columns", async () => {
    const multi = [
      { server: "l-ams", kind: "tcpInfo", verdict: "failed", target: "", round: 0, at, pingMs: null, newConnectionMs: null },
      { server: "l-ams", kind: "activeProbe", verdict: "failed", target: "cp.cloudflare.com", round: 1, at, pingMs: null, newConnectionMs: null },
      { server: "l-fra", kind: "activeProbe", verdict: "succeeded", target: "cp.cloudflare.com", round: 1, at, pingMs: 38, newConnectionMs: 120 },
      { server: "l-ams", kind: "activeProbe", verdict: "failed", target: "apple.com", round: 2, at, pingMs: null, newConnectionMs: null },
      { server: "l-fra", kind: "activeProbe", verdict: "succeeded", target: "apple.com", round: 2, at, pingMs: 44, newConnectionMs: 145 },
    ]
    daemon.set({ switches: [event("s1", "failureMove", multi)] })
    const { page, close } = await open("events", { width: 1280 })
    try {
      await page.getByRole("button", { name: "Server failed" }).click()
      const trigger = page.locator("li [data-slot=trigger-strip]")
      await trigger.waitFor()
      assert.match(await trigger.innerText(), /Trigger:[\s\S]*TCP stats failed on[\s\S]*Amsterdam/)
      const table = page.locator("li table")
      await table.waitFor()
      await page.evaluate(() => new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted))))
      assert.deepEqual(await table.getByRole("columnheader").allInnerTexts(), ["Server", "Ping (2 rounds)", "Connect", "Checks"])
      const rows = table.locator("tbody tr")
      assert.equal(await rows.count(), 2, "grouped to 1 row per server")
      assert.match(await rows.nth(0).innerText(), /Frankfurt[\s\S]*Picked[\s\S]*38 · 44 ms[\s\S]*120 · 145 ms[\s\S]*2\/2 passed/)
      assert.match(await rows.nth(1).innerText(), /Amsterdam[\s\S]*2\/2 failed/)
      await rows.nth(0).getByRole("button", { name: "2/2 passed" }).click()
      await until(async () => {
        const text = await card(page).innerText().catch(() => "")
        return text.includes("Round 1") && text.includes("cp.cloudflare.com") && text.includes("Round 2") && text.includes("apple.com")
      }, "per-round targets and latencies show in the Checks card")

      /* On a 390 px phone the table drops optional latency columns rather than scrolling sideways. */
      await page.setViewportSize({ width: 390, height: 900 })
      await page.goto(daemon.url + "events")
      await page.getByRole("button", { name: "Server failed" }).click()
      await table.waitFor()
      await page.evaluate(() => new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted))))
      assert.ok(await table.evaluate((el) => el.parentElement.scrollWidth <= el.parentElement.clientWidth), "at 390 px the table fits without scrolling")
      assert.deepEqual(await linesOf({ Trigger: trigger.getByText("Trigger:"), time: trigger.getByText(/^\d\d:\d\d/), server: trigger.getByText("Amsterdam") }), ["Trigger · time", "server"], "the trigger wraps beside its time")
      const narrowHeaders = await table.getByRole("columnheader").allInnerTexts()
      assert.equal(narrowHeaders[0], "Server")
      assert.equal(narrowHeaders.at(-1), "Checks")
    } finally {
      await close()
    }
  })

  test("17. on a phone the evidence keeps its checks in sight in either language, and a long name gives way to them", async () => {
    const round = (server, verdict, n) => ({ server, kind: "activeProbe", verdict, target: "apple.com", round: n, at, pingMs: verdict === "failed" ? null : 38, newConnectionMs: verdict === "failed" ? null : 120 })
    daemon.set({
      switches: [event("s1", "failureMove", [round("l-ams", "failed", 1), round("l-fra", "succeeded", 1), round("l-ams", "failed", 2), round("l-fra", "succeeded", 2)])],
      catalogue: daemon.catalogue().map((l) => (l.id === "l-ams" ? { ...l, label: "Amsterdam 12 VLESS Reality" } : l)),
    })
    for (const locale of ["en-US", "ru-RU"]) for (const width of [320, 360, 390]) {
      const { page, close } = await open("events", { width, touch: true, locale })
      try {
        const press = page.locator("[data-slot=row-press]")
        await press.waitFor({ state: "attached" })
        await press.tap({ position: { x: 4, y: 4 } })
        const table = page.locator("li table")
        await table.waitFor()
        await page.evaluate(() => new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted))))
        const seen = await table.evaluate((el) => {
          const frame = el.parentElement.getBoundingClientRect()
          return [...el.querySelectorAll("tbody tr")].map((tr) => {
            const [name, checks] = [tr.querySelector("td .truncate"), tr.lastElementChild.firstElementChild].map((x) => x.getBoundingClientRect())
            return { past: Math.round(checks.right - frame.right), apart: Math.round(checks.left - name.right), name: Math.round(name.width) }
          })
        })
        for (const { past, apart, name } of seen) assert.ok(past <= 0 && apart >= 0 && name >= 48, `${width} px, ${locale}: ${JSON.stringify(seen)}`)
      } finally {
        await close()
      }
    }
  })

  test("17. under a finger every point of a switch that opens goes to a link, its time or the row", async () => {
    daemon.set({ switches: [{ ...event("s2", "failureMove", [probe]), owner: { kind: "builtin", builtin: "all" } }] })
    const { page, close } = await open("events", { width: 390, touch: true })
    try {
      const row = page.locator("li").filter({ hasText: "Server failed" })
      await row.locator("[data-slot=row-press]").waitFor()
      assert.equal(await row.getByRole("link").count(), 2, "two links with a gap between them")
      const dead = await row.locator("[data-slot=collapsible] > div").first().evaluate((el) => {
        const box = el.getBoundingClientRect()
        const points = []
        const nearEdge = (at, from, to) => at - from < 8 || to - at < 8
        for (let x = box.left + 2; x < box.right - 1; x += 4) for (let y = box.top + 2; y < box.bottom - 1; y += 4) {
          if (nearEdge(x, box.left, box.right) && nearEdge(y, box.top, box.bottom)) continue // the card's rounded corners
          if (!document.elementFromPoint(x, y)?.closest("a, button")) points.push([Math.round(x - box.left), Math.round(y - box.top)])
        }
        return points
      })
      assert.deepEqual(dead, [])
    } finally {
      await close()
    }
  })

  test("17. an event's time is bare at rest with a ghost hover, and a press, a tap, or the keys' Enter or Space opens its card with the exact time, never the row's signals", async () => {
    daemon.set({ switches: [event("s2", "failureMove", [probe])] })
    for (const [engine, width] of [["chromium", 1280], ["chromium", 360], ["webkit", 1280], ["webkit", 360]]) {
      const touch = width < 640
      const { page, close } = await open("events", { width, touch, engine })
      try {
        const row = page.locator("li").filter({ hasText: "Server failed" })
        const when = row.getByRole("button", { name: AGO })
        await when.waitFor()
        const at = `${engine} ${width} px`
        const ground = () => when.evaluate((el) => getComputedStyle(el).backgroundColor)
        const cue = await when.evaluate((el) => {
          const s = getComputedStyle(el)
          return [s.textDecorationLine, s.backgroundColor]
        })
        assert.deepEqual(cue, ["none", "rgba(0, 0, 0, 0)"], `${at}: bare at rest, with no line under and no ground`)
        const shows = async (how) => {
          await until(async () => (await card(page).innerText().catch(() => "")).trim() === clock, `${at}: ${how} shows the time`)
          assert.equal(await row.getByRole("table").count(), 0, `${at}: ${how} opens its card, not the row`)
        }
        const label = await when.getAttribute("aria-label")
        const clock = label.slice(label.indexOf(", ") + 2)
        if (touch) await when.tap(); else await when.click()
        await shows(touch ? "a tap" : "a click")
        for (const key of ["Enter", " "]) {
          await page.keyboard.press("Escape")
          await until(async () => (await card(page).count()) === 0, `${at}: Esc closes it`)
          await row.getByRole("button", { name: "Server failed" }).focus()
          /* WebKit tabs to no button, so its focus is given. */
          if (engine === "webkit") await when.focus(); else await page.keyboard.press("Tab")
          await page.keyboard.press(key)
          await shows(`Tab then ${JSON.stringify(key)}`)
          await page.keyboard.press(key)
          await page.waitForTimeout(150)
          await shows(`a second ${JSON.stringify(key)}`)
        }
        if (!touch) {
          await page.keyboard.press("Escape")
          await until(async () => (await card(page).count()) === 0, `${at}: Esc closes it before hover`)
          await page.mouse.move(0, 0)
          await until(async () => (await ground()) === "rgba(0, 0, 0, 0)", `${at}: bare before hover`)
          await when.hover()
          await until(async () => (await ground()) !== "rgba(0, 0, 0, 0)", `${at}: a hover gives it a ghost ground`)
          await page.mouse.move(0, 0)
          await until(async () => (await ground()) === "rgba(0, 0, 0, 0)", `${at}: the ghost ground leaves with the pointer`)
        }
      } finally {
        await close()
      }
    }
  })
})

describe("Events at a glance", () => {
  const at = today(2 * 3600e3)
  const event = (id, reason, evidence) => ({
    id, owner: { kind: "slot", slot: "eu" }, slots: ["eu"], intent: 1, from: { kind: "up", server: "l-ams" }, to: { kind: "up", server: "l-fra" }, reason, requestedAt: at, appliedAt: at, evidence,
  })
  const probe = { server: "l-ams", kind: "activeProbe", verdict: "failed", target: "gstatic-204", round: 1, at, pingMs: null, newConnectionMs: null }

  test("17. Events' Filter and its chips keep the standard height with a mouse and under a finger", async () => {
    daemon.set({ switches: [event("s1", "exitChanged", [])] })
    for (const [width, height] of [[1280, 28], [360, 32]]) {
      const { page, close } = await open("events?client=eu&reason=exitChanged", { width, touch: width < 640 })
      try {
        for (const name of ["Filter", "Edit Connection filter", "Edit Event type filter"]) {
          const button = page.getByRole("button", { name, exact: true })
          await button.waitFor()
          assert.equal((await button.boundingBox()).height, height, `${width} px: ${name} is ${height} px tall`)
        }
      } finally {
        await close()
      }
    }
  })

  test("Events filters persist across reload, drop invalid values and stay synced after a sidebar click", async () => {
    daemon.set({ switches: [event("s1", "exitChanged", []), event("s2", "failureMove", [probe])] })
    const { page, close } = await open("events", { width: 1280 })
    const chip = page.getByRole("button", { name: "Edit Connection filter" }).getByText("EU", { exact: true })
    try {
      await eventFilter(page).click()
      await opened(page).getByRole("option", { name: /^EU/ }).click()
      await page.keyboard.press("Escape")
      await until(() => new URL(page.url()).searchParams.get("client") === "eu", "client written to URL")
      await page.reload()
      await chip.waitFor()
      await nav(page).getByRole("link", { name: "Events", exact: true }).click()
      await until(() => new URL(page.url()).searchParams.get("client") === "eu", "same-page sidebar click keeps address synced with mounted filter")
      await page.goto(`${daemon.url}events?client=eu,gone&reason=bogus&server=missing`)
      await chip.waitFor()
      await until(() => new URL(page.url()).search === "?client=eu", "only the valid connection remains")
      await eventFilter(page).click()
      assert.equal(await opened(page).getByRole("tab", { name: "Server", exact: true }).getAttribute("aria-selected"), "true", "first unset filter opens")
    } finally {
      await close()
    }
  })

  test("17. on a 360 px phone a switch that opens is its words' press, 40 px and more to a finger, apart at rest from one that doesn't, and its arrow never stands alone", async () => {
    daemon.set({ switches: [event("s1", "exitChanged", []), event("s2", "failureMove", [probe])] })
    const { page, close } = await open("events", { width: 360, touch: true })
    try {
      const row = (words) => page.locator("li").filter({ hasText: words })
      const press = row("Server failed").locator("[data-slot=row-press]")
      await press.waitFor()
      const box = await press.boundingBox()
      assert.ok(box.height >= 40 && box.width >= 160, `the press is the words' whole column: ${box.width}x${box.height}`)
      assert.equal(await press.getAttribute("aria-expanded"), "false", "it opens the signals")
      const ground = (words) => row(words).locator("[data-slot=collapsible] > div").first().evaluate((el) => getComputedStyle(el).backgroundColor)
      assert.notEqual(await ground("Server failed"), await ground("Exit changed"), "a row that opens rests on a ground of its own")
      assert.equal(await row("Exit changed").locator("[data-slot=row-press]").count(), 0)
      for (const words of ["Server failed", "Exit changed"]) {
        const apart = await row(words).locator("svg[aria-label=to]").evaluate((arrow) => {
          const [a, from] = [arrow.getBoundingClientRect(), arrow.previousElementSibling.getBoundingClientRect()]
          return Math.abs((a.top + a.bottom) / 2 - (from.top + from.bottom) / 2)
        })
        assert.ok(apart < 3, `${words}: the arrow stands on its from's line`)
      }
      await press.tap()
      await page.getByRole("columnheader", { name: "Server" }).waitFor()
    } finally {
      await close()
    }
  })

  test("a switch that opens answers the pointer, and one that doesn't stays as it is", async () => {
    daemon.set({ switches: [event("s1", "exitChanged", []), event("s2", "failureMove", [probe])] })
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("events", { theme })
      try {
        const ground = (words) => page.locator("li").filter({ hasText: words }).locator("[data-slot=collapsible] > div").first()
        await ground("Server failed").waitFor()
        const [opens, still] = [await underPointer(page, ground("Server failed")), await underPointer(page, ground("Exit changed"))]
        assert.notEqual(opens.hovered, opens.rest, `${theme}: it opens`)
        assert.equal(still.hovered, still.rest, `${theme}: it doesn't`)
      } finally {
        await close()
      }
    }
  })

  test("17. a move's from → to spans its card's full width under its first line, whose end holds the time, outside the row's press; at 1280 px the time's card opens to its left, over no other row's time", async () => {
    const later = new Date(Date.now() - 3600e3).toISOString()
    daemon.set({ switches: [event("s2", "failureMove", [probe]), { ...event("s3", "failureMove", [probe]), requestedAt: later, appliedAt: later }] })
    for (const width of [360, 1280]) {
      const { page, close } = await open("events", { width, touch: width < 640 })
      try {
        const row = page.locator("li").filter({ hasText: "Server failed" }).first()
        const press = row.locator("[data-slot=row-press]")
        await press.waitFor()
        const when = row.getByRole("button", { name: /ago, / })
        assert.equal(await press.locator("button").count(), 0, `${width} px: the time is not inside the press`)
        const ground = await row.locator("[data-slot=collapsible] > div").first().boundingBox()
        const moved = await row.locator("svg[aria-label=to]").evaluate((arrow) => arrow.parentElement.parentElement.parentElement.getBoundingClientRect().toJSON())
        const [w, p] = [await when.boundingBox(), await press.boundingBox()]
        assert.ok(Math.abs(ground.x + ground.width - 12 - (moved.x + moved.width)) < 1, `${width} px: the move runs to the card's right padding: ${JSON.stringify([ground, moved])}`)
        assert.ok(moved.y >= w.y + w.height - 8, `${width} px: the move stands under the time's line`)
        assert.ok(p.width >= ground.width - 24 - 1, `${width} px: the press spans the card: ${p.width} of ${ground.width}`)
        if (width === 1280) {
          await when.click()
          const shown = card(page)
          await shown.waitFor()
          const [c, next] = [await shown.boundingBox(), await page.locator("li").nth(1).getByRole("button", { name: /ago, / }).boundingBox()]
          assert.ok(c.x + c.width <= w.x + 1, `the card stands left of its time: ${JSON.stringify([c, w])}`)
          const covers = c.x < next.x + next.width && next.x < c.x + c.width && c.y < next.y + next.height && next.y < c.y + c.height
          assert.equal(covers, false, "the card covers no other row's time")
        }
      } finally {
        await close()
      }
    }
  })

  test("17. where motion is reduced a time's card opens at its full strength at once, in either theme", async () => {
    daemon.set({ switches: [event("s2", "failureMove", [probe])] })
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("events", { theme })
      try {
        await page.emulateMedia({ reducedMotion: "reduce" })
        const when = page.locator("li").filter({ hasText: "Server failed" }).getByRole("button", { name: AGO })
        await when.click()
        const shown = card(page)
        await shown.waitFor()
        const drawn = await shown.evaluate((wrapper) => {
          const els = [wrapper, ...wrapper.querySelectorAll("*")]
          return { faint: els.filter((el) => getComputedStyle(el).opacity !== "1").length, running: wrapper.getAnimations({ subtree: true }).filter((a) => a.playState === "running").length }
        })
        assert.deepEqual(drawn, { faint: 0, running: 0 }, theme)
      } finally {
        await close()
      }
    }
  })
})

describe("the list's page and the pointer", () => {
  test("17. a hovered entry's fill is softer than the open page's, in either theme, so the two never look alike", async () => {
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("", { theme, width: 1280 })
      try {
        const [here, other] = [nav(page).getByRole("link", { name: "Dashboard" }), nav(page).getByRole("link", { name: "Events" })]
        await here.waitFor()
        const fill = (el) => el.evaluate(async (e) => {
          await Promise.allSettled(e.getAnimations().map((a) => a.finished))
          return getComputedStyle(e).backgroundColor
        })
        const [open_, rest] = [await fill(here), await fill(other)]
        await other.hover()
        const hovered = await fill(other)
        assert.notEqual(hovered, rest, `${theme}: the hovered entry answers`)
        assert.notEqual(hovered, open_, `${theme}: and is not the open page's fill`)
        assert.equal(await here.locator("span.font-medium").count(), 1, `${theme}: the open page's name in medium weight`)
        const violet = await page.evaluate(() => ["var(--primary)", "color-mix(in oklch, var(--primary) 86%, black)"].map((bg) => { const probe = document.body.appendChild(Object.assign(document.createElement("i"), { style: `background-color: ${bg}` })); const got = getComputedStyle(probe).backgroundColor; probe.remove(); return got }))
        await nav(page).getByRole("link", { name: /^All servers/ }).hover()
        assert.ok(!violet.includes(await fill(nav(page).getByRole("link", { name: /^All servers/ }))), `${theme}: a hovered entry takes no primary fill`)
      } finally {
        await close()
      }
    }
  })
})

describe("the Ink-Stays Rule on the write path's controls", () => {
  /** A text's or a mark's colour as drawn once its transitions have ended. */
  const inkOf = (locator) => locator.evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished))
    return getComputedStyle(el).color
  })
  /** The ink of each of `marks` at rest, focused, hovered and, last, pressed, the pointer left down on the control. */
  const states = async (page, control, marks) => {
    const inks = async () => Promise.all(marks.map(inkOf))
    const rest = await inks()
    await control.focus()
    const focused = await inks()
    await control.hover()
    const hovered = await inks()
    await page.mouse.down()
    const pressed = await inks()
    return { rest, focused, hovered, pressed }
  }
  const same = (got, what) => {
    for (const state of ["focused", "hovered", "pressed"]) assert.deepEqual(got[state], got.rest, `${what} ${state}`)
  }

  test("17. a mark keeps its colour in every state of the toast's buttons, its button and its ×", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await page.locator("[data-slot=source-heading]").locator("button[aria-label^='Rename ']").click()
      await page.getByLabel("Name of Aurora").fill("Mine")
      let theirs = false
      await page.route("**/api/sources/aurora", async (r) => {
        if (r.request().method() === "PUT" && !theirs) {
          theirs = true
          daemon.renameSource("aurora", "Theirs")
        }
        await r.continue()
      })
      await page.keyboard.press("Enter")
      const said = toast(page, "changed to")
      await said.waitFor()
      const mine = said.getByRole("button", { name: "Keep mine" })
      const rest = await inkOf(mine)
      await mine.focus()
      assert.equal(await inkOf(mine), rest, "Keep mine focused")
      await mine.hover()
      assert.equal(await inkOf(mine), rest, "Keep mine hovered")
      const dismiss = said.getByRole("button", { name: "Dismiss" })
      same(await states(page, dismiss, [dismiss.locator("svg")]), "the toast's ×")
      await page.mouse.up()
    } finally {
      await close()
    }
  })

  test("17. a mark keeps its colour in every state of a delete dialog's row: its Exit at rest, hovered, pressed, focused and open, and its pick while it is out", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      const exit = usedBy.getByRole("combobox", { name: "Exit of EU" })
      await exit.waitFor()
      const marks = [exit.locator("span").first(), exit.locator("svg").last()]
      const got = await states(page, exit, marks)
      same(got, "the row's Exit")
      await page.mouse.up()
      await until(async () => (await exit.getAttribute("aria-expanded")) === "true", "its menu open")
      assert.deepEqual(await Promise.all(marks.map(inkOf)), got.rest, "the row's Exit open")
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/slots/eu", async (r) => { await held; await r.continue() }, { times: 1 })
      await page.locator("[data-radix-popper-content-wrapper]").locator('[data-value="direct"]').click()
      await usedBy.getByLabel("Repointing EU").waitFor()
      assert.equal(await inkOf(exit.getByText("Direct")), got.rest[0], "the pick while it is out keeps the value's ink")
      release()
    } finally {
      await close()
    }
  })

  test("17. a source's chosen Refresh keeps its ink focused, hovered and pressed", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Settings for Aurora" }).click()
      const choice = page.getByRole("dialog", { name: "Settings" }).getByRole("radiogroup", { name: "Refresh" }).getByRole("radio", { checked: true })
      same(await states(page, choice, [choice]), "the chosen Refresh")
    } finally {
      await close()
    }
  })

  test("17. Add and a source's Save keep their ink while Pending, the spinner in it, and a refused field keeps its text's and its label's", async () => {
    const { page, close } = await open("servers")
    try {
      await addMenu(page, "Source")
      const dialog = page.getByRole("dialog", { name: "Add source" })
      const field = dialog.getByLabel("URL or servers", { exact: true })
      await field.fill("not a list of servers")
      await dialog.getByLabel("Name", { exact: true }).fill("Odd")
      const add = dialog.getByRole("button", { name: "Add", exact: true })
      const typed = await inkOf(field)
      const name = dialog.getByText("Name", { exact: true })
      const label = await inkOf(name)
      const ink = await inkOf(add)
      let release
      const held = new Promise((done) => { release = done })
      await page.route(/\/api\/sources\/[^/]+$/, async (r) => { if (r.request().method() === "PUT") await held; await r.continue() })
      await add.click()
      await add.locator("[data-slot=spinner]").waitFor()
      assert.deepEqual([await inkOf(add), await inkOf(add.locator("[data-slot=spinner]"))], [ink, ink], "Add and its spinner while it is out")
      release()
      await until(async () => (await field.getAttribute("aria-invalid")) === "true", "the refused field ringed")
      assert.equal(await inkOf(field), typed, "the refused text keeps its ink")
      assert.equal(await inkOf(name), label, "the label keeps its colour")
    } finally {
      await close()
    }
    seedTroubled()
    const settings = await open("sources/pasted", { width: 1280 })
    try {
      await settings.page.getByRole("button", { name: "Settings for Pasted" }).click()
      const dialog = settings.page.getByRole("dialog", { name: "Settings" })
      const servers = dialog.getByRole("textbox", { name: "Servers" })
      await servers.fill("not a valid server")
      const save = dialog.getByRole("button", { name: "Save", exact: true })
      const label = dialog.getByText("Servers", { exact: true })
      const [ink, typed, labelInk] = [await inkOf(save), await inkOf(servers), await inkOf(label)]
      let release
      const held = new Promise((done) => { release = done })
      await settings.page.route("**/api/sources/pasted", async (r) => { if (r.request().method() === "PUT") await held; await r.continue() })
      await save.click()
      await save.locator("[data-slot=spinner]").waitFor()
      assert.deepEqual([await inkOf(save), await inkOf(save.locator("[data-slot=spinner]"))], [ink, ink], "Save and its spinner while it is out")
      release()
      await until(async () => (await servers.getAttribute("aria-invalid")) === "true", "the refused Servers text ringed")
      assert.deepEqual([await inkOf(servers), await inkOf(label)], [typed, labelInk], "the refused text and its label keep their ink")
    } finally {
      await settings.close()
    }
  })
})

describe("a heading's rename", () => {
  test("17. a heading's name is its rename's button, 28 px tall with 8 px corners, and opening its field moves nothing under it", async () => {
    for (const width of [1280, 360]) {
      const { page, close } = await open("groups/all-aurora", { width, touch: width < 640 })
      try {
        const pencil = page.locator("[data-slot=main]").getByRole("button", { name: /^Rename / })
        await pencil.waitFor()
        const drawn = await pencil.evaluate((el) => { const r = el.getBoundingClientRect(); return [r.width >= 28, r.height, getComputedStyle(el).borderTopLeftRadius] })
        assert.deepEqual(drawn, [true, 28, "8px"], `${width} px`)
        const under = page.locator("[data-slot=main] table")
        const before = (await under.boundingBox()).y
        await pencil.click()
        await page.getByLabel(/^Name of /).waitFor()
        assert.equal((await under.boundingBox()).y, before, `${width} px: what is under the heading stays where it was`)
      } finally {
        await close()
      }
    }
  })
})

describe("Delete's dialog and the focus", () => {
  /** What has the focus, by its tag and its name. */
  const focused = (page) => page.evaluate(() => { const el = document.activeElement; return `${el?.tagName} ${el?.getAttribute("aria-label") ?? el?.textContent?.trim()}` })

  test("17. a delete's Cancel comes first and Delete second, on a phone and a wide screen, and a route moved off it says where it goes now", async () => {
    const { page, close } = await open("sources/aurora", { width: 1280 })
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const dialog = page.getByRole("alertdialog")
      await dialog.getByRole("button", { name: "Cancel" }).waitFor()
      for (const width of [1280, 360]) {
        await page.setViewportSize({ width, height: 800 })
        const order = await dialog.evaluate(async (el, wide) => {
          await Promise.allSettled(el.getAnimations().map((a) => a.finished))
          const [c, d] = [...el.querySelectorAll("[data-slot=alert-dialog-footer] > button")].map((b) => b.getBoundingClientRect())
          return wide ? c.right <= d.left : c.bottom <= d.top
        }, width >= 640)
        assert.ok(order, `${width} px: Cancel before Delete`)
      }
      await page.setViewportSize({ width: 1280, height: 800 })
      await dialog.getByRole("combobox", { name: "Exit of EU" }).click()
      await page.locator("[data-radix-popper-content-wrapper]").locator('[data-value="direct"]').click()
      const moved = dialog.getByRole("region", { name: "Moved" })
      await moved.waitFor()
      assert.equal((await moved.innerText()).replace(/\s+/g, " ").trim(), "EU Direct", "the slot and where it goes now")
      assert.equal(await moved.getByRole("img", { name: "to" }).count(), 1)
      await dialog.getByRole("button", { name: "Close" }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. a delete's rows put each Exit beside its name, and on a phone under it", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      const parts = { EU: usedBy.getByText("EU", { exact: true }), Exit: usedBy.getByRole("combobox", { name: "Exit of EU" }) }
      await parts.Exit.waitFor()
      for (const [width, lines] of [[480, ["EU · Exit"]], [390, ["EU", "Exit"]]]) {
        await page.setViewportSize({ width, height: 900 })
        assert.deepEqual(await linesOf(parts), lines, `${width} px`)
      }
    } finally {
      await close()
    }
  })

  test("17. a fixed row hands the keys to the next row's Select new exit, and the last one to Close, with Delete one Tab on", async () => {
    const second = { ...daemon.slot("eu"), id: "eu2", name: "EU 2", createdAt: new Date(Date.now() + 60_000).toISOString() }
    second.unifi = { ...second.unifi, name: "EU 2", interface: "pxa2" }
    daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["eu2", second]]) })
    const { page, close } = await open("sources/aurora", { width: 1280 })
    try {
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const dialog = page.getByRole("alertdialog")
      const usedBy = dialog.getByRole("region", { name: "Used by" })
      for (const [name, next] of [["EU", "Exit of EU 2"], ["EU 2", "Close"]]) {
        const exit = usedBy.getByRole("combobox", { name: `Exit of ${name}`, exact: true })
        await exit.click()
        await page.locator("[data-radix-popper-content-wrapper]").locator('[data-value="direct"]').click()
        await exit.waitFor({ state: "detached" })
        await until(async () => (await focused(page)) === `BUTTON ${next}`, `after ${name}, the keys on ${next}: ${await focused(page)}`)
      }
      assert.equal(await dialog.getByRole("button", { name: "Delete", exact: true }).isEnabled(), true)
      await page.keyboard.press("Tab")
      assert.equal(await focused(page), "BUTTON Delete", "one Tab on from Close is Delete")
      assert.equal(await dialog.isVisible(), true, "the keys alone deleted nothing")
    } finally {
      await close()
    }
  })

  /** EU and two more slots like it on Aurora, EU 2 and EU 3, each a row of Aurora's delete. */
  const threeSlots = () => {
    const like = (id, name, n) => {
      const slot = { ...daemon.slot("eu"), id, name, createdAt: new Date(Date.now() + n * 60_000).toISOString() }
      return { ...slot, unifi: { ...slot.unifi, name, interface: `pxa${n + 1}` } }
    }
    daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["eu2", like("eu2", "EU 2", 1)], ["eu3", like("eu3", "EU 3", 2)]]) })
  }
  /** Holds `method` on `path` until the returned `release` is called. */
  const holdRequest = async (page, path, method = "PUT") => {
    let release
    const released = new Promise((r) => { release = r })
    let held = false
    await page.route(`**/${path}`, async (r) => {
      if (r.request().method() === method) { held = true; await released }
      await r.continue()
    })
    return { release: () => release(), held: () => held }
  }
  const pickDirect = async (page, exit) => {
    await exit.click()
    await page.locator("[data-radix-popper-content-wrapper]").locator('[data-value="direct"]').click()
  }

  test("17. a fixed row hands the keys past a row whose repoint is still out, to the next that takes a press, and with none to Close", async () => {
    threeSlots()
    const { page, close } = await open("sources/aurora", { width: 1280 })
    try {
      const eu = await holdRequest(page, "api/slots/eu")
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      const exit = (name) => usedBy.getByRole("combobox", { name: `Exit of ${name}`, exact: true })
      await pickDirect(page, exit("EU"))
      await until(eu.held, "EU's repoint is out")
      await until(async () => (await exit("EU").getAttribute("aria-disabled")) === "true", "EU's Exit takes no press while it is out")
      await pickDirect(page, exit("EU 2"))
      await exit("EU 2").waitFor({ state: "detached" })
      await until(async () => (await focused(page)) === "BUTTON Exit of EU 3", `the keys skip EU, still out, for EU 3: ${await focused(page)}`)
      await pickDirect(page, exit("EU 3"))
      await exit("EU 3").waitFor({ state: "detached" })
      await until(async () => (await focused(page)) === "BUTTON Close", `EU alone left and still out, the keys on Close: ${await focused(page)}`)
      assert.equal(await exit("EU").getAttribute("aria-disabled"), "true", "EU's repoint still out")
      eu.release()
      await exit("EU").waitFor({ state: "detached" })
      await page.getByRole("alertdialog").getByRole("button", { name: "Close" }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. Enter on Remove rule hands the keys on to Close once the rule is removed, never leaving them on the dialog's frame", async () => {
    daemon.set(library([manualList("us", "US streaming", "video.example\n")], [routeOf("sr-tv", "Home", { kind: "direct" }, [routeRule("r1", { kind: "block" }, { refs: [{ source: "us", slice: "" }] })])]))
    const { page, close } = await open("rulesets", { width: 1440 })
    try {
      await page.locator("[data-slot=main]").getByRole("button", { name: "Delete US streaming", exact: true }).click()
      const dialog = page.getByRole("alertdialog", { name: "Delete US streaming?" })
      const remove = dialog.getByRole("button", { name: "Remove rule 1 of Home" })
      await remove.focus()
      await page.keyboard.press("Enter")
      await remove.waitFor({ state: "detached" })
      await until(async () => (await focused(page)) === "BUTTON Close", `the keys on Close: ${await focused(page)}`)
      assert.equal(await dialog.getByRole("button", { name: "Delete", exact: true }).isEnabled(), true)
    } finally {
      await close()
    }
  })

  test("17. a slot deleted elsewhere while its repoint was out reads removed, never as moved to the Exit it was on", async () => {
    const { page, close } = await open("sources/aurora", { width: 1280 })
    try {
      await page.route("**/api/slots/eu", async (r) => {
        if (r.request().method() === "PUT") daemon.deleteSlot("eu")
        await r.continue()
      })
      await page.getByRole("button", { name: "Delete Aurora" }).click()
      const dialog = page.getByRole("alertdialog")
      const was = await dialog.getByRole("combobox", { name: "Exit of EU", exact: true }).innerText()
      await pickDirect(page, dialog.getByRole("combobox", { name: "Exit of EU", exact: true }))
      await until(() => requests("PUT", "api/slots/eu").length === 1, "the repoint is sent")
      const moved = dialog.getByRole("region", { name: "Moved" })
      await moved.waitFor()
      const words = (await moved.innerText()).replace(/\s+/g, " ").trim()
      assert.equal(words, "EU removed", `gone, not moved to ${was}: ${words}`)
      assert.equal(await moved.getByRole("img", { name: "to" }).count(), 0, "no arrow to an Exit")
    } finally {
      await close()
    }
  })

  test("17. Esc, Cancel and a Delete that lands each leave the focus on the page: back on what opened the dialog, or on the heading once that went with what was deleted", async () => {
    daemon.set({ groups: new Map([["all-aurora", daemon.group("all-aurora")], ["paris", groupView("paris", 1, { name: "Paris", members: rule(["aurora"], ["FR"]) })]]) })
    const { page, close } = await open("groups/paris")
    try {
      const opener = page.getByRole("button", { name: "Delete Paris" })
      const dialog = page.getByRole("alertdialog", { name: "Delete Paris?" })
      for (const [how, end] of [["Esc", () => page.keyboard.press("Escape")], ["Cancel", () => dialog.getByRole("button", { name: "Cancel" }).click()]]) {
        await opener.focus()
        await page.keyboard.press("Enter")
        await dialog.waitFor()
        await end()
        await dialog.waitFor({ state: "detached" })
        await until(async () => (await focused(page)) === "BUTTON Delete Paris", `${how} gives the focus back to Delete: ${await focused(page)}`)
      }
      await opener.click()
      await dialog.getByRole("button", { name: "Delete", exact: true }).click()
      await page.waitForURL((url) => !url.pathname.endsWith("/groups/paris"))
      await until(async () => /^H1 /.test(await focused(page)), `the deleted group's page is gone, so the focus is on the heading: ${await focused(page)}`)
    } finally {
      await close()
    }
  })
})

describe("round 5: a dialog's Cancel, light's layers, menus on a phone, the list's hover, a delete's rows and Events' Clear", () => {
  const settle = (locator) => locator.evaluate(async (el) => {
    await Promise.allSettled(el.closest("[role=dialog], [role=alertdialog]")?.getAnimations({ subtree: true }).map((a) => a.finished) ?? [])
    const r = el.getBoundingClientRect()
    return { width: r.width, height: r.height, fits: el.scrollWidth <= el.clientWidth }
  })

  test("17. Add source's Cancel is as wide as its word, never squared to the ×", async () => {
    for (const width of [1280, 360]) {
      const { page, close } = await open("", { width, touch: width < 640 })
      try {
        if (width < 640) await page.getByRole("button", { name: "Menu", exact: true }).click()
        await nav(page).getByRole("button", { name: "Add", exact: true }).click()
        await page.getByRole("menuitem", { name: "Source", exact: true }).click()
        const dialog = page.getByRole("dialog", { name: "Add source" })
        const cancel = dialog.getByRole("button", { name: "Cancel", exact: true })
        await cancel.waitFor()
        const [words, x] = [await settle(cancel), await settle(dialog.getByRole("button", { name: "Close", exact: true }))]
        assert.ok(words.width >= 57 && words.fits, `${width} px: Cancel ${words.width}×${words.height}`)
        assert.equal(x.width, x.height, `${width} px: the × is square`)
        assert.ok(words.width > x.width, `${width} px: Cancel is wider than the ×`)
      } finally {
        await close()
      }
    }
  })

  test("17. in light the page, its cards and its popovers are white, and its inks read 4.8:1 on it", async () => {
    const { page, close } = await open("settings", { theme: "light", width: 1280 })
    try {
      await page.locator("[data-slot=card]").first().waitFor()
      const got = await page.evaluate(() => {
        const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
        const rgb = (colour) => { paint.clearRect(0, 0, 1, 1); paint.fillStyle = colour; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3) }
        const lum = (c) => rgb(c).map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 }).reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0)
        const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
        const css = (name) => { const probe = document.body.appendChild(document.createElement("i")); probe.style.color = `var(${name})`; const c = getComputedStyle(probe).color; probe.remove(); return c }
        const page = getComputedStyle(document.body).backgroundColor
        const inks = ["--foreground", "--muted-foreground", "--primary", "--destructive", "--warning"].map((n) => [n, ratio(css(n), page)])
        return { page: rgb(page), card: rgb(getComputedStyle(document.querySelector("[data-slot=card]")).backgroundColor), popover: rgb(css("--popover")), inks }
      })
      assert.deepEqual(got.page, [255, 255, 255], "the page")
      assert.deepEqual(got.card, [255, 255, 255], "a card")
      assert.deepEqual(got.popover, [255, 255, 255], "a popover")
      for (const [name, ratio] of got.inks) assert.ok(ratio >= 4.8, `${name}: ${ratio.toFixed(2)}:1`)
    } finally {
      await close()
    }
  })

  test("17. a hovered entry of the list takes three fifths of the open page's fill, in either theme", async () => {
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("", { theme, width: 1280 })
      try {
        const other = nav(page).getByRole("link", { name: "Events" })
        await other.hover()
        const [hovered, want] = await other.evaluate(async (el) => {
          await Promise.allSettled(el.getAnimations().map((a) => a.finished))
          const probe = document.body.appendChild(document.createElement("i"))
          probe.style.backgroundColor = "color-mix(in oklab, var(--sidebar-accent) 60%, transparent)"
          const want = getComputedStyle(probe).backgroundColor
          probe.remove()
          return [getComputedStyle(el).backgroundColor, want]
        })
        assert.equal(hovered, want, theme)
      } finally {
        await close()
      }
    }
  })

  test("17. Events' Clear gives the keys to Filter", async () => {
    const at = new Date(Date.now() - 3600e3).toISOString()
    daemon.set({ switches: [{ id: "s1", owner: { kind: "slot", slot: "eu" }, slots: ["eu"], intent: 1, from: { kind: "up", server: "l-ams" }, to: { kind: "up", server: "l-fra" }, reason: "exitChanged", requestedAt: at, appliedAt: at, evidence: [] }] })
    const { page, close } = await open("events", { width: 360, touch: true })
    try {
      await page.locator("li").filter({ hasText: "Exit changed" }).waitFor()
      const menu = await eventTypes(page)
      await menu.getByRole("option", { name: /Server failed/ }).click()
      await page.keyboard.press("Escape")
      await menu.waitFor({ state: "detached" })
      await page.getByText("No match", { exact: true }).waitFor()
      await page.getByRole("button", { name: "Clear", exact: true }).click()
      await page.locator("li").filter({ hasText: "Exit changed" }).waitFor()
      assert.ok(await eventFilter(page).evaluate((el) => el === document.activeElement))
    } finally {
      await close()
    }
  })

  test("17. a fixed row of a delete stays where it stood, its moved line in its place, so the rows under it never move", async () => {
    for (const width of [1280, 360]) {
      daemon.reset()
      const second = { ...daemon.slot("eu"), id: "eu2", name: "EU 2", createdAt: new Date(Date.now() + 60_000).toISOString() }
      second.unifi = { ...second.unifi, name: "EU 2", interface: "pxa2" }
      daemon.set({ slots: new Map([["eu", daemon.slot("eu")], ["eu2", second]]) })
      const { page, close } = await open("sources/aurora", { width, touch: width < 640 })
      try {
        if (width < 640) {
          const more = page.getByRole("button", { name: "More for Aurora" })
          for (const how of ["Escape", "Cancel"]) {
            await more.click()
            await page.getByRole("menuitem", { name: "Delete" }).click()
            await page.getByRole("alertdialog").waitFor()
            if (how === "Escape") await page.keyboard.press("Escape")
            else await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click()
            await page.getByRole("alertdialog").waitFor({ state: "detached" })
            await page.locator("[role=menu]").waitFor({ state: "detached" })
            await until(() => more.evaluate((el) => el === document.activeElement), `phone More → Delete returns focus to More on ${how}`)
          }
          await more.click()
          await page.getByRole("menuitem", { name: "Delete" }).click()
        } else {
          await page.getByRole("button", { name: "Delete Aurora" }).click()
        }
        const usedBy = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
        const [first, next] = ["Exit of EU", "Exit of EU 2"].map((name) => usedBy.getByRole("combobox", { name, exact: true }))
        await next.waitFor()
        await settle(next)
        const rows = usedBy.getByRole("listitem")
        const tops = async () => rows.evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)))
        const [before, nextAt] = [await tops(), (await next.boundingBox()).y]
        await first.click()
        await page.locator("[data-radix-popper-content-wrapper]").locator('[data-value="direct"]').click()
        await first.waitFor({ state: "detached" })
        assert.equal((await rows.first().innerText()).replace(/\s+/g, " ").trim(), "EU Direct", `${width} px: EU's row says where it goes now, in its place`)
        assert.deepEqual(await tops(), before, `${width} px: no row moved`)
        assert.equal((await next.boundingBox()).y, nextAt, `${width} px: EU 2's Exit stays put`)
        await until(async () => (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Exit of EU 2", `${width} px: the keys on EU 2's Exit`)
        await next.click()
        await page.locator("[data-radix-popper-content-wrapper]").locator('[data-value="direct"]').click()
        const moved = page.getByRole("alertdialog").getByRole("region", { name: "Moved" })
        await moved.waitFor()
        assert.equal(await usedBy.count(), 0, "Used by goes once nothing is left to fix")
        assert.equal((await moved.innerText()).replace(/\s+/g, " ").trim(), "EU Direct EU 2 Direct")
      } finally {
        await close()
      }
    }
  })

  test("type steps by the pointer, not the width: a mouse reads 12px at any width, a finger 14px with 16px fields", async () => {
    for (const coarse of [false, true]) {
      const { page, context, close } = await open("servers", { width: 390, height: 844, touch: coarse })
      try {
        if (coarse) await (await context.newCDPSession(page)).send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
        await page.locator("tbody tr").first().waitFor()
        const size = (locator) => locator.evaluate((el) => getComputedStyle(el).fontSize)
        const [body, field] = coarse ? ["14px", "16px"] : ["12px", "12px"]
        const at = coarse ? "a finger" : "a mouse at 390px"
        assert.equal(await size(page.locator("#main-content > div")), body, `${at}: the page's words`)
        assert.equal(await size(page.locator("table").first()), body, `${at}: a table's`)
        assert.equal(await size(page.locator("[data-slot=main]").getByRole("button", { name: "Filter", exact: true })), body, `${at}: a button's`)
        assert.equal(await size(page.getByPlaceholder("Search")), field, `${at}: a field's, which a phone never zooms into`)
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${at}: nothing past the screen's edge`)
      } finally {
        await close()
      }
    }
  })

  test("coarse pointer keeps Skip to content out of flow and phone inputs at least 16px", async () => {
    const { page, context, close } = await open("", { width: 390, height: 844, touch: true })
    try {
      const cdp = await context.newCDPSession(page)
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "pointer", value: "coarse" }, { name: "hover", value: "none" }] })
      await board(page).waitFor()
      const mainX = () => page.locator("[data-slot=main]").evaluate((el) => Math.round(el.getBoundingClientRect().left))
      assert.equal(await mainX(), 0, "hidden skip link does not push main sideways on coarse pointer")
      const skip = page.getByRole("link", { name: "Skip to content" })
      await skip.focus()
      assert.equal(await skip.evaluate((el) => getComputedStyle(el).position), "fixed", "focused skip link stays fixed on coarse pointer")
      assert.equal(await mainX(), 0, "focused skip link does not push main sideways")
      await page.goto(daemon.url + "settings")
      const apiKey = page.getByLabel("API key", { exact: true })
      await apiKey.waitFor()
      assert.ok(parseFloat(await apiKey.evaluate((el) => getComputedStyle(el).fontSize)) >= 16, "phone input font size stays >= 16px")

      // Rulesets' toolbar Search and + Add match at 32px on touch.
      daemon.set(library([manualList("us", "US streaming", "video.example\n")]))
      await page.goto(daemon.url + "rulesets")
      const listSearch = page.getByRole("textbox", { name: "Search rulesets, tags, or domain/IP" }).locator("..")
      const addList = page.getByRole("main").getByRole("button", { name: "Add", exact: true })
      await addList.waitFor()
      assert.equal(Math.round((await listSearch.boundingBox()).height), 32, "Rulesets' Search is 32px on touch")
      assert.equal(Math.round((await addList.boundingBox()).height), 32, "+ Add matches Search at 32px on touch")

      // Dropdown radio items and filter options reach 44px on touch.
      await page.getByRole("button", { name: /^Theme/ }).click()
      const darkItem = page.getByRole("menuitemradio", { name: "Dark" })
      await darkItem.waitFor()
      assert.ok((await darkItem.evaluate((el) => el.offsetHeight)) >= 44, "Theme dropdown radio item is >= 44px on touch")
      await page.keyboard.press("Escape")

      daemon.set({ switches: [{ id: "s1", owner: { kind: "slot", slot: "eu" }, slots: ["eu"], intent: 1, from: { kind: "up", server: "l-ams" }, to: { kind: "up", server: "l-fra" }, reason: "exitChanged", requestedAt: today(3600e3), appliedAt: today(3600e3), evidence: [] }] })
      await page.goto(daemon.url + "events")
      await eventFilter(page).click()
      const opt = opened(page).getByRole("option", { name: /^EU/ })
      await opt.waitFor()
      assert.ok((await opt.evaluate((el) => el.offsetHeight)) >= 44, "Filter option is >= 44px on touch")
      await page.keyboard.press("Escape")

      // Group row checkbox hit area spans >= 44px tall on touch.
      await page.goto(daemon.url + "groups/all-aurora")
      const box = page.locator("tbody").getByRole("checkbox").first()
      await box.waitFor()
      const hitTall = await box.evaluate((el) => {
        const r = el.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const hits = (y) => { const hit = document.elementFromPoint(cx, y); return hit === el || el.contains(hit) }
        let top = r.top, bottom = r.bottom
        for (let y = r.top - 0.5; y >= r.top - 24; y -= 0.5) { if (hits(y)) top = y; else break }
        for (let y = r.bottom + 0.5; y <= r.bottom + 24; y += 0.5) { if (hits(y)) bottom = y; else break }
        return Math.round(bottom - top)
      })
      assert.ok(hitTall >= 44, `group checkbox tap height reaches >= 44px (got ${hitTall})`)
    } finally {
      await close()
    }
  })

  /** The contrast, as WCAG has it, of the focused control's ring with each ground it touches: the fill it stands in or around, and for
   * a ring outside the control the ground there too. Canvas mixes the colours as the page draws them. */
  const ringContrast = (page) => page.evaluate(async () => {
    const el = document.activeElement.closest("[data-slot=input-group]") ?? document.activeElement
    await Promise.allSettled(el.getAnimations().map((a) => a.finished))
    const layers = getComputedStyle(el).boxShadow.split(/,(?![^(]*\))/).map((layer) => layer.trim())
    const ring = layers.find((layer) => /0px 0px 0px 2px/.test(layer))
    if (!ring) throw new Error(`no ring on ${el.outerHTML.slice(0, 200)}: ${layers.join(" | ")}`)
    const canvas = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
    const painted = (colours) => {
      canvas.clearRect(0, 0, 1, 1)
      for (const colour of colours) { canvas.fillStyle = colour; canvas.fillRect(0, 0, 1, 1) }
      return [...canvas.getImageData(0, 0, 1, 1).data]
    }
    const grounds = (from) => { const all = []; for (let at = from; at; at = at.parentElement) all.unshift(getComputedStyle(at).backgroundColor); return all }
    const lum = ([r, g, b]) => [r, g, b].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
    const inset = ring.includes("inset")
    const colour = ring.match(/(?:rgba?|oklab|oklch|color)\([^)]+\)/)[0]
    const [fill, around] = [grounds(el), grounds(el.parentElement)]
    const drawn = painted([...(inset ? fill : around), colour])
    return { fill: ratio(drawn, painted(fill)), ...(inset ? {} : { around: ratio(drawn, painted(around)) }) }
  })
  const ringReads = async (page, what) => {
    for (const [on, ratio] of Object.entries(await ringContrast(page))) assert.ok(ratio >= 3, `${what}: the ring reads ${ratio.toFixed(2)}:1 on its ${on}`)
  }

  test("a focus ring reads 3:1 and more in either theme, on the sidebar's entries, a button, a field and a dialog's Delete", async () => {
    for (const theme of ["light", "dark"]) {
      const { page, close } = await open("groups/all-aurora", { width: 1280, theme })
      try {
        await nav(page).getByRole("link", { name: "Dashboard" }).waitFor()
        await page.keyboard.press("Tab") // Skip to content
        await page.keyboard.press("Tab") // the wordmark
        await ringReads(page, `${theme}, the wordmark`)
        await page.keyboard.press("Tab")
        await ringReads(page, `${theme}, an entry`)
        for (let i = 0; i < 12 && await page.evaluate(() => document.activeElement.getAttribute("aria-current")) !== "page"; i++) await page.keyboard.press("Tab")
        assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-current")), "page", "on the page's own entry")
        await ringReads(page, `${theme}, the page's own entry`)
        await page.getByRole("textbox", { name: "Search servers", exact: true }).focus()
        await ringReads(page, `${theme}, a search`)
        await page.getByRole("button", { name: "Delete All Aurora", exact: true }).focus()
        await ringReads(page, `${theme}, the heading's Delete`)
        await page.keyboard.press("Enter")
        const remove = page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true })
        await remove.focus()
        await ringReads(page, `${theme}, the dialog's Delete`)
      } finally {
        await close()
      }
    }
  })

  test("the top bar holds an external UniFi link that opens the console root in a new tab and fits on a 360 px phone", async () => {
    for (const width of [360, 1280]) {
      const { page, close } = await open("", { width })
      try {
        const header = page.locator("[data-slot=main] > header")
        const link = header.getByRole("link", { name: "Open UniFi (opens in new tab)", exact: true })
        await link.waitFor()
        assert.equal(await link.getAttribute("href"), "/")
        assert.equal(await link.getAttribute("target"), "_blank")
        assert.equal(await link.getAttribute("rel"), "noreferrer")
        assert.equal((await link.innerText()).trim(), width === 360 ? "" : "UniFi", "a phone's bar has its icon alone")
        const [hb, lb] = [await header.boundingBox(), await link.boundingBox()]
        assert.ok(lb.x >= hb.x && lb.x + lb.width <= hb.x + hb.width + 1, `fits inside header at ${width} px`)
      } finally {
        await close()
      }
    }
  })
})
