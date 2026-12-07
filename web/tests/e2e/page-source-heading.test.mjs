// The page end to end against the fake daemon: a source's heading, its week and its refreshes.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, troubledSources } from "./fake-daemon.mjs"
import {
  servePage, BASE, browser, card, daemon, headingOf, nav, open, readoutOf, refreshButton, requests, rowsOf, seedTroubled,
  shownWords, toast, toneOf, until, weekButton, weekPlace,
} from "./page-harness.mjs"

servePage()

/** Each state as its heading reads after the name, its dot and its toned words, and its list entry. */
const STATES = {
  steady: { dot: "Online", words: "Expires in 40d 80.0 GB 10d 7d 24m ago Maintenance on Sunday night, 02:00 to 04:00 UTC. Servers in Frankfurt may drop for a few minutes. Mark read",
    tones: { "Expires in": "muted", "Expires in 40d": "plain", "80.0 GB": "plain", "10d": "plain", "7d": "muted", "24m ago": "plain" }, list: "3" },
  soon: { dot: "Expires in 3d · 5.0 GB left · 9 failovers in 7d · Refresh failing", words: "Expires in 3d 5.0 GB 7d 9 6h ago",
    tones: { "Expires in 3d": "warn", "5.0 GB": "warn", "7d": "muted", "9": "warn", "6h ago": "warn" }, listTones: { "5.0 GB left": "warn", "9 failovers in 7d": "warn", "Refresh failing": "warn" }, list: "3 Expires in 3d · 5.0 GB left · 9 failovers in 7d · Refresh failing" },
  expired: { dot: "Expired 2d ago · 25 failovers in 7d", words: "Expired 2d ago 7d 25 24m ago",
    tones: { "Expired 2d ago": "bad", "25": "warn" }, listTones: { "25 failovers in 7d": "warn" }, list: "3 Expired 2d ago · 25 failovers in 7d" },
  limit: { dot: "0 GB left · Refresh failing", words: "Expires in 30d 0 GB 6d 7d 6h ago",
    tones: { "0 GB": "bad", "6d": "plain", "7d": "muted", "6h ago": "warn" }, listTones: { "0 GB left": "bad", "Refresh failing": "warn" }, list: "3 0 GB left · Refresh failing" },
  stale: { dot: "Online", words: "Expires in 40d — GB 7d 24m ago", tones: { "— GB": "muted", "7d": "muted" }, list: "3" },
  unlimited: { dot: "Online", words: "7d 24m ago", tones: { "7d": "muted" }, list: "3" },
  unreported: { dot: "Online", words: "7d 24m ago", tones: { "7d": "muted" }, list: "3" },
  new: { dot: "Refreshing…", week: false, words: "", tones: {}, list: "" },
  broken: { dot: "Initial refresh failed", week: false, words: "", tones: {}, listTones: { "Initial refresh failed": "bad" }, list: "Initial refresh failed" },
  pasted: { dot: "No servers", words: "7d", tones: { "7d": "muted" }, listTones: { "No servers": "bad" }, list: "No servers" },
}

/** A failing refresh's card as it reads: the reason, then each row, its name and its value. */
const failureOf = async (why) => {
  await why.locator("[data-slot=rows]").waitFor()
  const reason = (await why.innerText()).split("\n")[0]
  const rows = await why.locator("[data-slot=row]").evaluateAll((all) => {
    const shown = (c) => [...c.childNodes].map((n) => (n.nodeType === Node.TEXT_NODE ? n.textContent : n.classList.contains("sr-only") ? "" : shown(n))).join("")
    return all.map((row) => [...row.children].map((c) => shown(c).trim()).join(" "))
  })
  return [reason, ...rows].join(" | ")
}

describe("a source's heading", () => {
  for (const [width, theme] of [[360, "dark"], [768, "light"], [1280, "dark"]]) {
    test(`17. each state reads as written in the heading, each trouble in its colour, at ${width} px, ${theme}`, async () => {
      const t = seedTroubled()
      const states = STATES
      const { page, close } = await open("sources/steady", { width, theme })
      try {
        for (const id of t.ids) {
          const want = states[id]
          const name = t.sources.find((x) => x.id === id).name
          await page.goto(daemon.url + `sources/${id}`)
          const heading = headingOf(page)
          await heading.getByRole("button", { name: `Rename ${name}` }).waitFor()
          if (want.week !== false) await weekButton(page).waitFor()
          const shown = await shownWords(heading.getByRole("heading"))
          assert.ok(shown === name || (shown.endsWith("…") && name.startsWith(shown.slice(0, -1))), `${id} at ${width} px: its name reads ${shown}`)
          /* A failing refresh's age waits for its refreshes. */
          const after = async () => (await shownWords(heading)).slice(shown.length + 1)
          await until(async () => (await after()) === want.words, `${id} at ${width} px ${theme}: ${want.words}`).catch(() => {})
          assert.equal(await after(), want.words, `${id} at ${width} px ${theme}`)
          assert.equal(await heading.getByRole("img", { name: want.dot, exact: true }).count(), 1, `${id}: one dot, heard as its own reasons, the faint Pending one while the first refresh runs`)
          assert.equal(await heading.getByRole("img", { name: /^(Unstable|Offline)$/ }).count(), 0, `${id}: never a server's Unstable or Offline`)
          if (id === "new") {
            const refresh = heading.getByRole("button", { name: "Refreshing…" })
            assert.deepEqual([await refresh.locator("[data-slot=spinner]").count(), await refresh.locator("svg.lucide-refresh-cw").count(), await refresh.isDisabled()], [1, 0, true], "while the first refresh runs Refresh is Pending as any button whose action is out: the spinner, and no press")
          }
          await heading.getByRole("img", { name: want.dot, exact: true }).waitFor()
          for (const [words, tone] of Object.entries(want.tones)) assert.equal(await toneOf(heading.getByText(words, { exact: true }).first()), tone, `${id} at ${width} px ${theme}: ${words}`)
          const refreshBtn = heading.getByRole("button", { name: /^Refresh/ })
          const failingRefresh = await refreshBtn.count() === 1 && await toneOf(refreshBtn) !== "plain" && await refreshBtn.locator("[data-slot=spinner]").count() === 0
          assert.deepEqual(await heading.evaluate((el) => [...el.querySelectorAll("svg.lucide-circle-alert, svg.lucide-circle-x")].map((svg) => svg.closest("button")?.getAttribute("aria-label")?.startsWith("Refresh") ?? false)),
            failingRefresh ? [true] : [], `${id}: a failing Refresh swaps its sign for its fault mark, and no other mark stands beside a trouble`)
          assert.doesNotMatch(await shownWords(heading), /\d (m|h|d|mo|y)\b/, `${id}: no time has a space before its unit`)
          assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), `${id} at ${width} px: no sideways scrolling`)
        }
      } finally {
        await close()
      }
    })
  }

  for (const [width, theme] of [[360, "dark"], [768, "light"], [1280, "dark"]]) {
    test(`17. the list shows each source's dot, name and count, and under them only its troubles in words with no mark and no bar, in the heading's words, colours and order, at ${width} px, ${theme}`, async () => {
      const t = seedTroubled()
      /* Limit with its expiry 3 days off: amber before red in the heading's order, and the list keeps that order. */
      const limit = daemon.source("limit")
      daemon.set({ sources: new Map(daemon.sources().map((x) => [x.id, x.id === "limit" ? { ...limit, origin: { ...limit.origin, provider: { ...limit.origin.provider, quota: { ...limit.origin.provider.quota, expires: new Date(Date.now() + 3 * 864e5).toISOString() } } } } : x])) })
      const states = STATES
      const { page, close } = await open("servers", { width, theme })
      try {
        if (width === 360) await page.getByRole("button", { name: "Menu" }).click()
        const list = nav(page)
        await list.locator('a[href$="/groups/shaky"]').waitFor()
        const listTones = (entry) => entry.locator("[data-slot=troubles]").evaluate((el) => {
          const token = (name) => { const probe = document.createElement("span"); probe.style.color = `var(${name})`; document.body.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c }
          const [bad, warn, muted] = [token("--destructive"), token("--warning"), token("--muted-foreground")]
          const tone = (e) => ({ [bad]: "bad", [warn]: "warn", [muted]: "muted" })[getComputedStyle(e).color] ?? getComputedStyle(e).color
          const words = [...el.querySelectorAll(":scope > span")].map((unit) => [unit.firstElementChild.textContent, tone(unit.firstElementChild)])
          const dots = [...el.querySelectorAll(":scope > span")].slice(0, -1).map((unit) => unit.lastChild.textContent === " ·" && tone(unit))
          return { words, dots }
        })
        for (const id of t.ids) {
          const want = states[id]
          const entry = list.locator(`a[href$="/sources/${id}"]`)
          const words = id === "limit" ? "3 Expires in 3d · 0 GB left · Refresh failing" : want.list
          assert.equal(await shownWords(entry), [t.sources.find((x) => x.id === id).name, words].filter(Boolean).join(" "), `${id}'s list entry at ${width} px`)
          /* A dot whose every reason stands under the name is only drawn, so its words are heard once. */
          if (/[A-Za-z]/.test(words)) assert.equal(await entry.getByRole("img").count(), 0, `${id}: its dot is drawn, its troubles heard`)
          else await entry.getByRole("img", { name: want.dot, exact: true }).waitFor()
          assert.equal(await entry.locator("[data-slot=spinner]").count(), want.list === "" ? 1 : 0, `${id}: a spinner where its count goes while its first refresh runs`)
          assert.equal(await entry.locator("svg:not([data-slot=spinner]):not([data-slot=announcement-mark] svg)").count(), 0, `${id}: no trouble mark in the list`)
          assert.equal(await entry.locator("[data-slot=announcement-mark]").count(), id === "steady" ? 1 : 0, `${id}: unread announcement mark only on steady`)
          assert.equal(await entry.locator("[data-slot=progress]").count(), 0, `${id}: no bar`)
          if (!/[A-Za-z]/.test(words)) continue
          const { words: troubles, dots } = await listTones(entry)
          assert.ok(dots.every((tone) => tone === "muted"), `${id}: each " ·" is muted and ends its trouble`)
          const heading = { ...want.tones, ...want.listTones, ...(id === "limit" && { "Expires in 3d": "warn" }) }
          for (const [trouble, tone] of troubles) assert.equal(tone, heading[trouble], `${id}: ${trouble} in the heading's colour`)
        }
        assert.equal(await shownWords(list.locator('a[href$="/groups/shaky"]')), "Shaky 3 8 failovers in 7d", "a group's entry names its own troubles")
        assert.deepEqual((await listTones(list.locator('a[href$="/groups/shaky"]'))).words.map(([, tone]) => tone), ["warn"], "a group's amber trouble is amber")
        assert.equal(await shownWords(list.getByText("Sources", { exact: true })), "Sources", "the section's heading is its name alone")
        assert.equal(await list.getByText("servers", { exact: true }).count(), 0, "with no word for the count")
        assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), `${width} px: no sideways scrolling`)
      } finally {
        await close()
      }
    })
  }

  test("17. until the server list lands every entry's count is one fixed-size spinner and none takes a servers trouble; once its read failed nothing in the list waits, each entry's count the muted dash, the failure in the page and on All servers as the muted cross whose card holds the reason and Retry, at 1280 and 390 px", async () => {
    seedTroubled()
    const shaky = daemon.group("shaky")
    daemon.set({ groups: new Map([["shaky", shaky], ["void", { ...shaky, id: "void", name: "Void", resolved: [], firstChoice: null, moves7d: 0 }]]) })
    const entries = (page) => nav(page).locator('a[href$="/servers"], a[href*="/sources/"], a[href*="/groups/"]')
    const counts = (page) => entries(page).evaluateAll((links) => links.map((a) => {
      const title = a.querySelector("[data-slot=item-title]")
      const spinner = title.querySelector("[data-slot=spinner]")
      const box = spinner && getComputedStyle(spinner)
      return { name: title.firstElementChild.textContent, count: spinner ? `spinner ${box.width}x${box.height}` : title.lastElementChild.textContent, troubles: a.querySelector("[data-slot=troubles]")?.textContent ?? "" }
    }))
    let release
    const held = new Promise((done) => { release = done })
    const { page, close } = await open("events")
    try {
      await page.route("**/api/servers?*", async (r) => { await held; await r.continue() })
      await page.reload()
      await nav(page).locator('a[href$="/groups/void"]').waitFor()
      const waiting = await counts(page)
      assert.equal(waiting.length, troubledSources().sources.length + 3, "All servers, every source and both groups")
      /* A first refresh that failed is the view's own word, which waits on no list, and says the count. */
      assert.deepEqual(waiting.filter((e) => e.troubles === "Initial refresh failed").map((e) => e.name), ["Broken"])
      assert.deepEqual([...new Set(waiting.filter((e) => e.name !== "Broken").map((e) => e.count))], ["spinner 12pxx12px"], "every other count, a group's and the longest name's too, is the same spinner")
      assert.ok(waiting.every((e) => !/No servers?( up)?\b/.test(e.troubles)), `no entry reads as having no servers: ${JSON.stringify(waiting.filter((e) => /No server/.test(e.troubles)))}`)
      release()
      await until(async () => (await nav(page).locator("[data-slot=spinner]").count()) === troubledSources().sources.filter((x) => x.origin.kind === "remote" && x.origin.fetch.updatedAt === null && x.origin.fetch.failures === 0).length, "the counts landed")
      const [shaky, empty] = ["Shaky", "Void"].map((name) => counts(page).then((all) => all.find((e) => e.name === name)))
      assert.match((await empty).troubles, /^No servers$/, "a group with none reads so once the list is read")
      assert.equal((await empty).count, "Void", "with no count beside its name, since its words say it")
      assert.equal((await shaky).count, "3", "a group with servers keeps its count")
    } finally {
      await close()
    }
    daemon.set({ readFails: { "api/servers": 10 } })
    const failed = await open("servers")
    try {
      await failed.page.getByRole("main").getByRole("button", { name: "Retry" }).waitFor()
      await failed.page.waitForTimeout(200)
      assert.equal(await nav(failed.page).locator("[data-slot=spinner], [data-slot=skeleton]").count(), 0, "nothing in the list waits for a read that has failed")
      const shown = await counts(failed.page)
      assert.deepEqual([...new Set(shown.filter((e) => e.name !== "All servers" && e.name !== "Broken").map((e) => e.count))], ["—"], "every entry's count is the muted dash")
      assert.ok(shown.every((e) => !/No server/.test(e.troubles)), "and no entry reads as having no servers")
      assert.equal(await failed.page.getByRole("alert").count(), 1, "the failure stands once in the page")
      for (const width of [1280, 390]) {
        await failed.page.setViewportSize({ width, height: 844 })
        if (width < 768) await failed.page.getByRole("button", { name: "Menu" }).click()
        const list = failed.page.locator("nav[aria-label=Main]:visible")
        const mark = list.getByRole("button", { name: "All servers: HTTP 502", exact: true })
        await mark.waitFor()
        assert.equal(await toneOf(mark), "muted", `${width} px: All servers carries the muted cross`)
        const link = await list.locator('a[href$="/servers"]').elementHandle()
        const gap = await mark.locator("svg").evaluate((svg, a) => a.getBoundingClientRect().right - svg.getBoundingClientRect().right, link)
        await link.dispose()
        assert.ok(Math.abs(gap - 10) < 2, `${width} px: in the count's place, ${gap} px from the entry's right edge`)
        await mark.click()
        const why = card(failed.page)
        await why.getByRole("button", { name: "Retry" }).waitFor()
        assert.equal((await why.innerText()).replace(/\s+/g, " ").trim(), "HTTP 502 Retry", `${width} px: its card holds the reason and Retry`)
        assert.equal(await toneOf(why.getByText("HTTP 502", { exact: true })), "muted", `${width} px: the reason muted`)
        await failed.page.keyboard.press("Escape")
        if (width < 768) await failed.page.keyboard.press("Escape")
      }
      await failed.page.setViewportSize({ width: 1440, height: 900 })
      const line = failed.page.locator("[data-slot=table-line]")
      const [row, retryAt] = [await line.boundingBox(), await line.getByRole("button", { name: "Retry" }).boundingBox()]
      assert.ok(Math.abs(row.x + row.width - 8 - (retryAt.x + retryAt.width)) < 2, `Retry at the row's right end, as a page's failed row has it: ${JSON.stringify({ row, retryAt })}`)
      daemon.set({ readFails: {} })
      await failed.page.getByRole("main").getByRole("button", { name: "Retry" }).click()
      await nav(failed.page).locator('a[href$="/servers"]').getByText(String(troubledSources().servers.filter((x) => x.presence !== "tombstone").length), { exact: true }).waitFor()
    } finally {
      await failed.close()
    }
  })

  /** The phone's list in its sheet: its scroller, and where a row stands against the edges the list fades. */
  const sheetList = async (page) => {
    /* Short enough that the list scrolls whatever its entries say. */
    await page.setViewportSize({ width: 390, height: 520 })
    await page.getByRole("button", { name: "Menu" }).click()
    const list = page.locator("[data-slot=sheet-content] nav[aria-label=Main]")
    const viewport = list.locator("[data-slot=scroll-area-viewport]")
    await viewport.waitFor()
    await list.locator('a[href*="/groups/"]').first().waitFor()
    const place = (row) => viewport.evaluate((v, r) => {
      const [a, b] = [r.getBoundingClientRect(), v.getBoundingClientRect()]
      return { scrollTop: v.scrollTop, overflows: v.scrollHeight > v.clientHeight + 1, top: a.top - b.top, bottom: b.bottom - a.bottom, room: v.scrollHeight - v.clientHeight - v.scrollTop }
    }, row)
    return { list, viewport, place }
  }

  test("17. at 390 px the sheet opens at the first entry with the Menu's worst dot, and once the server list's read has failed it opens at its top, All servers and its cross in sight", async () => {
    seedTroubled()
    {
      const { page, close } = await open("events", { width: 390 })
      try {
        const { list, place } = await sheetList(page)
        const allServers = list.locator('a[href$="/servers"]')
        const handle = await allServers.elementHandle()
        await until(async () => (await place(handle)).scrollTop > 0, "the list scrolled to its first red entry")
      } finally {
        await close()
      }
    }
    daemon.set({ readFails: { "api/servers": 10 } })
    const { page, close } = await open("servers", { width: 390 })
    try {
      await page.getByRole("main").getByRole("button", { name: "Retry" }).waitFor()
      const { list, place } = await sheetList(page)
      const mark = list.getByRole("button", { name: "All servers: HTTP 502", exact: true })
      await mark.waitFor()
      await page.waitForTimeout(300)
      const at = await place(await list.locator('a[href$="/servers"]').elementHandle())
      assert.ok(at.overflows, "the list is longer than the sheet")
      assert.equal(at.scrollTop, 0, "the sheet opens at its top")
      assert.ok(at.top >= 0, "All servers stands in sight")
    } finally {
      await close()
    }
  })

  test("17. at 390 px a row whose card is open stands clear of the list's faded edge, so it keeps its full ink", async () => {
    seedTroubled()
    daemon.set({ readFails: { "api/servers": 10 } })
    const { page, close } = await open("events", { width: 390 })
    try {
      const { list, viewport, place } = await sheetList(page)
      const mark = list.getByRole("button", { name: "All servers: HTTP 502", exact: true })
      await mark.waitFor()
      const row = await list.locator("[data-slot=card-row]").elementHandle()
      /* All servers half under the top edge's fade, its cross still in sight. */
      await viewport.evaluate((v) => { v.scrollTop = 14 })
      await until(async () => { const at = await place(row); return at.top < 32 && at.scrollTop > 0 }, `the row under the top edge's fade: ${JSON.stringify(await place(row))}`)
      await mark.click()
      await card(page).getByRole("button", { name: "Retry" }).waitFor()
      await page.waitForTimeout(200)
      const at = await place(row)
      assert.ok(at.scrollTop === 0 || at.top >= 32 - 1, `clear of the top edge's fade, or no fade there: ${JSON.stringify(at)}`)
      assert.ok(at.room <= 1 || at.bottom >= 32 - 1, `clear of the bottom edge's fade: ${JSON.stringify(at)}`)
      assert.equal(await mark.getAttribute("aria-expanded"), "true", "its card stays open")
    } finally {
      await close()
    }
  })

  test("17. once the view's read has failed the list waits for nothing: no entry skeletons and All servers' count the muted dash", async () => {
    daemon.set({ badShape: true })
    const { page, close } = await open("")
    try {
      await page.getByRole("button", { name: "Reload" }).waitFor()
      await page.waitForTimeout(200)
      assert.equal(await nav(page).locator("[data-slot=spinner], [data-slot=skeleton], [data-slot=list-waiting]").count(), 0, "no spinner and no entry in its waiting shape")
      assert.equal(await shownWords(nav(page).locator('a[href$="/servers"]')), "All servers —")
    } finally {
      await close()
    }
  })

  test("17. a heading with server trouble, expiry, traffic and a week holds one centre line at 1280 px, the bar and the week beside their words, and at 1024 and 390 px Refresh and the menu stay on the name's line with the facts under it, in both themes", async () => {
    /** Steady with every server down, and with or without the provider's Account and Support. */
    const seed = (links) => {
      const t = seedTroubled()
      const steady = daemon.source("steady")
      const provider = links ? steady.origin.provider : { ...steady.origin.provider, profileUrl: "", supportUrl: "" }
      daemon.set({
        catalogue: t.servers.map((x) => (x.source === "steady" ? { ...x, health: { ...x.health, verdict: "failed" } } : x)),
        sources: new Map(daemon.sources().map((x) => [x.id, x.id === "steady" ? { ...steady, origin: { ...steady.origin, provider } } : x])),
      })
    }
    for (const [theme, links, width] of [["dark", false, 1280], ["light", true, 1280], ["dark", false, 1024], ["light", false, 390]]) {
      seed(links)
      const { page, close } = await open("sources/steady", { width, theme })
      const where = `${theme} ${width} px${links ? " with Account and Support" : ""}`
      try {
        const heading = headingOf(page)
        await weekButton(page).waitFor()
        await heading.getByText("No server up", { exact: true }).waitFor()
        const boxes = await heading.evaluate((el) => {
          const box = (e) => { const r = e.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, right: r.right, centre: (r.top + r.bottom) / 2, height: r.height } }
          return {
            name: box(el.querySelector("h2")),
            dot: box(el.querySelector("[role=img]")),
            marks: [...el.querySelectorAll("[data-slot=source-facts] span[aria-hidden], [data-slot=week-strip]")].filter((m) => m.getBoundingClientRect().width >= 64).map(box),
            facts: [...el.querySelector("[data-slot=source-facts]").children].map(box),
            actions: [...el.querySelectorAll("button, a")].filter((b) => b.offsetWidth > 0 && /^(Refresh|More for|Settings for|Delete|Account|Support)\b/.test(b.ariaLabel ?? b.textContent)).map(box),
            heading: box(el),
          }
        })
        const onNameLine = (b) => Math.abs(b.top - boxes.name.top) <= 6
        assert.ok(boxes.actions.length >= 2 && boxes.actions.every(onNameLine), `${where}: Refresh and the actions are on the name's line`)
        assert.ok(Math.max(...boxes.actions.map((b) => b.right)) >= boxes.heading.right - 1, `${where}: the actions end the line`)
        if (width === 1280 && !links) {
          assert.ok(boxes.facts.every(onNameLine), `${where}: the facts sit between the name and the actions`)
          const centres = [boxes.dot, ...boxes.facts, ...boxes.actions, ...boxes.marks].map((b) => b.centre)
          assert.ok(Math.max(...centres) - Math.min(...centres) <= 1.5, `${where}: the dot, the facts, the bar, the week, Refresh and the actions share one centre line: ${centres.join(", ")}`)
          assert.equal(boxes.marks.length, 2, `${where}: the bar and the week's strip stand on the line`)
          assert.ok(boxes.facts.every((b) => b.height <= 28), `${where}: no fact takes a second line`)
        }
        if (width < 1280) assert.ok(boxes.facts.every((b) => b.top >= boxes.name.bottom), `${where}: every fact is under the name`)
        if (width === 1024) assert.equal(new Set(boxes.facts.map((b) => Math.round(b.top))).size, 1, `${where}: wrapped facts span full width on one line`)
        assert.ok(await page.evaluate(() => document.scrollingElement.scrollWidth <= innerWidth), `${where}: no sideways scrolling`)
      } finally {
        await close()
      }
    }
  })

  test("17. Delete on a group's heading is the source's Delete: the plain outlined icon, not red, with no ground of its own", async () => {
    const { page, close } = await open("sources/aurora", { width: 1280 })
    const look = (button) => button.evaluate((el) => {
      const style = getComputedStyle(el)
      return { variant: el.dataset.variant, color: style.color, ground: style.backgroundColor, border: style.borderColor, radius: style.borderRadius, size: `${el.offsetWidth}x${el.offsetHeight}` }
    })
    try {
      const ofSource = page.getByRole("button", { name: "Delete Aurora" })
      await ofSource.waitFor()
      const source = await look(ofSource)
      await page.goto(daemon.url + "groups/all-aurora")
      const ofGroup = page.getByRole("button", { name: "Delete All Aurora" })
      await ofGroup.waitFor()
      assert.deepEqual(await look(ofGroup), source, "one form on both headings")
      assert.equal(source.variant, "outline")
      assert.notEqual(await toneOf(ofGroup), "bad", "Delete isn't red")
    } finally {
      await close()
    }
  })

  test("17. from 880 px a source's actions are Refresh, Settings, Account, Support, then Delete, not red; below, Refresh and a menu of them; a pasted source keeps Settings and Delete", async () => {
    seedTroubled()
    const actions = (page) => headingOf(page).locator("button:visible, a:visible").evaluateAll((els) => els.map((el) => el.getAttribute("aria-label") ?? el.textContent.trim()))
    const wide = await open("sources/steady", { width: 1280 })
    try {
      const heading = headingOf(wide.page)
      await heading.getByRole("link", { name: "Account" }).waitFor()
      const shown = (await actions(wide.page)).filter((n) => !/^(Rename|Expires|80\.0|7d: 2 failovers|Maintenance|Mark read)/.test(n))
      assert.deepEqual(shown, ["Refresh, last worked 24 minutes ago", "Settings for Steady", "Account (opens in new tab)", "Support (opens in new tab)", "Delete Steady"])
      assert.equal(await heading.getByRole("link", { name: "Account" }).getAttribute("href"), "https://panel.example/me")
      const look = (control) => control.evaluate((el) => { const { color, backgroundColor, borderColor } = getComputedStyle(el); return { color, backgroundColor, borderColor } })
      const settings = await look(heading.getByRole("button", { name: "Settings for Steady" }))
      for (const name of ["Account", "Support"]) assert.deepEqual(await look(heading.getByRole("link", { name })), settings, `${name} looks like Settings`)
      assert.notEqual(await toneOf(heading.getByRole("button", { name: "Delete Steady" })), "bad", "Delete isn't red")
      await wide.page.goto(daemon.url + "sources/unlimited")
      await heading.getByRole("button", { name: "Delete Unlimited" }).waitFor()
      assert.equal(await heading.getByRole("link").count(), 0, "Account and Support show only when the provider sends them")
    } finally {
      await wide.close()
    }
    const narrow = await open("sources/steady", { width: 360 })
    try {
      const heading = headingOf(narrow.page)
      await heading.getByRole("button", { name: "More for Steady" }).click()
      assert.deepEqual(await narrow.page.getByRole("menuitem").allInnerTexts(), ["Settings", "Account", "Support", "Delete"])
      await narrow.page.getByRole("menuitem", { name: "Settings" }).click()
      await narrow.page.getByRole("dialog", { name: "Settings" }).getByLabel("URL", { exact: true }).waitFor()
      await narrow.page.keyboard.press("Escape")
      await narrow.page.goto(daemon.url + "sources/pasted")
      await heading.getByRole("button", { name: "Delete Pasted" }).waitFor()
      assert.equal(await heading.getByRole("button", { name: "Settings for Pasted" }).isVisible(), true, "a pasted source keeps Settings as a button")
      assert.equal(await heading.getByRole("button", { name: /^(More for |Refresh)/ }).count(), 0, "and has no Refresh and no menu")
    } finally {
      await narrow.close()
    }
  })

  test("17. a fact opens its card on hover and on keyboard focus, the dot opens none, and focus moves through the name, each fact with a card, Refresh and the actions", async () => {
    seedTroubled()
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const heading = headingOf(page)
      await weekButton(page).waitFor()
      await heading.getByRole("button", { name: "Rename Steady" }).focus()
      const order = []
      for (let i = 0; i < 9; i++) {
        order.push(await page.evaluate(() => {
          const el = document.activeElement
          const words = [...el.childNodes].filter((n) => !(n instanceof Element && n.classList.contains("sr-only"))).map((n) => n.textContent.trim()).filter(Boolean).join(" ")
          return el.getAttribute("aria-label") ?? words
        }))
        if (i === 1) assert.match(await card(page).innerText(), /^[A-Z][a-z]{2} \d{1,2}, \d\d:\d\d$/, "focus opens the expiry's card, its date and time, with no year inside 12 months")
        await page.keyboard.press("Tab")
      }
      const want = ["Rename Steady", "Expires in 40d", "80.0 GB", "7d: 2 failovers in the last 7 days, in use on 5 of them", "Refresh, last worked 24 minutes ago", "Settings for Steady", "Account (opens in new tab)", "Support (opens in new tab)", "Delete Steady"]
      assert.ok(order.every((w, i) => w.startsWith(want[i])), `focus moves ${order.join(" | ")}`)
      await page.mouse.move(0, 0)
      await heading.getByRole("button", { name: /^80\.0 GB left/ }).hover()
      await until(async () => /^80\.0 \/ 100 GB\n2\.0 GB\s*18\.0 GB\s*[A-Z][a-z]{2} \d{1,2}$/.test(await card(page).innerText().catch(() => "")), "the traffic's card on hover")
      assert.equal(await card(page).locator("svg").count(), 3, "sent, received and the refill each beside its sign")
      assert.match(await heading.getByRole("button", { name: /^80\.0 GB left/ }).evaluate((el) => el.textContent), /sent 2\.0 GB, received 18\.0 GB, resets [A-Z][a-z]{2} \d{1,2}/, "the signs are heard as words")
      await page.mouse.move(0, 0)
      await page.goto(daemon.url + "sources/soon")
      await heading.getByRole("img", { name: STATES.soon.dot, exact: true }).hover()
      await page.waitForTimeout(600)
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, "the dot opens no card: each reason stands beside it in the heading")
      assert.equal(await heading.getByRole("img", { name: STATES.soon.dot, exact: true }).evaluate((el) => el.tabIndex), -1, "the dot takes no focus")
    } finally {
      await close()
    }
  })

  test("17. on touch a tap toggles a fact's card, a tap on Refresh refreshes, and touch long-press never blocks native contextmenu on links or buttons", async () => {
    seedTroubled()
    const { page, context, close } = await open("sources/steady", { width: 360, touch: true })
    try {
      const heading = headingOf(page)
      const expiry = heading.getByRole("button", { name: /^Expires in 40d/ })
      const open = () => card(page).isVisible().catch(() => false)
      await expiry.tap()
      await until(open, "a tap opens the card")
      assert.equal((await expiry.boundingBox()).height >= 28, true, "its tap area is 28px tall")
      await expiry.tap()
      await until(async () => !(await open()), "a second tap closes it")
      await expiry.tap()
      await until(open, "a tap opens it again")
      await page.getByRole("table", { name: "Servers" }).tap({ position: { x: 10, y: 10 } })
      await until(async () => !(await open()), "a tap elsewhere closes it")
      await expiry.tap()
      await until(open, "and again")
      await page.keyboard.press("Escape")
      await until(async () => !(await open()), "Esc closes it")

      const refresh = refreshButton(page)
      const box = await refresh.boundingBox()
      const cdp = await context.newCDPSession(page)
      const at = [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }]
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at })
      await page.waitForTimeout(600)
      const contextCancelled = await refresh.evaluate((el) => !el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })))
      assert.equal(contextCancelled, false, "long press never blocks native contextmenu")
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] })
      assert.equal(await open(), false, "long press opens no fake tooltip")
      await refresh.tap()
      await until(() => requests("POST", "api/sources/steady/refresh").length === 1, "a tap refreshes")
      assert.equal(await open(), false, "a tap shows no card")
    } finally {
      await close()
    }
  })

  test("17. hover cards: mouse click closes open Fact, switching Tip buttons is instant with zero overlap, and Account/Support links carry no native title or blocked contextmenu", async () => {
    seedTroubled()
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const heading = headingOf(page)
      /* 1. No double tooltips (native title) on Tip-wrapped Account/Support links. */
      const account = heading.getByRole("link", { name: /^Account\b/ })
      const support = heading.getByRole("link", { name: /^Support\b/ })
      const settings = heading.getByRole("button", { name: /^Settings for\b/ })
      assert.equal(await account.getAttribute("title"), null, "Account link has no native title doubling Tip")
      assert.equal(await support.getAttribute("title"), null, "Support link has no native title doubling Tip")
      const linkMenuBlocked = await account.evaluate((el) => !el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })))
      assert.equal(linkMenuBlocked, false, "Account link keeps native contextmenu for copy-link")

      /* 2. Switching between Tip buttons is instant (warm 0ms) with at most 1 popover (zero overlap). */
      await settings.hover()
      await until(async () => (await card(page).innerText().catch(() => "")).trim() === "Settings", "cold hover opens Settings tip")
      const t0 = Date.now()
      await account.hover()
      await until(async () => (await card(page).innerText().catch(() => "")).trim() === "Account", "warm switch opens Account tip")
      const switchMs = Date.now() - t0
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 1, "zero overlapping popovers on switch")
      assert.ok(switchMs < 200, `warm switch should be immediate (<200ms), got ${switchMs}ms`)
      await support.hover()
      await until(async () => (await card(page).innerText().catch(() => "")).trim() === "Support", "warm switch opens Support tip")
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 1, "still only one popover")

      /* 3. Mouse click on an open Fact closes it and keeps it closed until pointer leaves. */
      const expiry = heading.getByRole("button", { name: /^Expires in 40d/ })
      await expiry.hover()
      await until(async () => await card(page).isVisible().catch(() => false), "hover opens Fact card")
      await expiry.click()
      await until(async () => (await page.locator("[data-radix-popper-content-wrapper]").count()) === 0, "mouse click closes open Fact card")
      await page.waitForTimeout(350)
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, "Fact stays closed while pointer remains on trigger")
      await expiry.click()
      await until(async () => await card(page).isVisible().catch(() => false), "clicking again reopens Fact card")
      await page.mouse.move(0, 0)
    } finally {
      await close()
    }
  })

  test("17. on touch a tap opens a fact's card though the page is busy past a frame after the finger lifts, before the tap's click", async () => {
    seedTroubled()
    const { page, close } = await open("sources/steady", { width: 360, touch: true })
    try {
      const expiry = headingOf(page).getByRole("button", { name: /^Expires in 40d/ })
      await expiry.waitFor()
      await page.evaluate(() => window.addEventListener("pointerup", () => { const end = performance.now() + 40; while (performance.now() < end); }))
      for (let i = 0; i < 3; i++) {
        await page.evaluate(() => document.activeElement?.blur())
        await expiry.tap()
        await until(() => card(page).isVisible().catch(() => false), `tap ${i + 1} opens the card`, 3000)
        await page.keyboard.press("Escape")
        await until(async () => !(await card(page).isVisible().catch(() => false)), "Esc closes it")
      }
    } finally {
      await close()
    }
  })

  test("17. a long name takes three lines and is cut by the word, the pencil after its last letter, and renaming holds the whole name", async () => {
    const t = seedTroubled()
    const full = t.sources.find((x) => x.id === "expired").name
    const { page, close } = await open("sources/expired", { width: 360 })
    try {
      const name = headingOf(page).getByRole("button", { name: `Rename ${full}` })
      await name.waitFor()
      const { lines, text, pencilLast } = await name.evaluate((el) => {
        const lineHeight = parseFloat(getComputedStyle(el).lineHeight)
        const [box, pencil] = [el.getBoundingClientRect(), el.querySelector("svg").getBoundingClientRect()]
        return { lines: Math.round(box.height / lineHeight), text: el.querySelector("span").textContent, pencilLast: pencil.top >= box.bottom - lineHeight - 1 }
      })
      assert.equal(lines, 3)
      assert.ok(text.endsWith("…") && !/[,.([{-]…$/.test(text), `cut with nothing hanging: ${text}`)
      assert.ok(full.startsWith(text.slice(0, -1)) && /^[\s,]/.test(full.slice(text.length - 1)), `cut at a word: ${text}`)
      assert.ok(pencilLast, "the pencil is on the last line")
      await name.click()
      assert.equal(await page.getByRole("textbox", { name: `Name of ${full}` }).inputValue(), full)
    } finally {
      await close()
    }
  })

  test("17. the week's card is its readout, 7d over Failovers and In use each after its mark, over the strip's line with the seven days' letters, today's bold and last, the readout reading the six hours under the pointer and the band through the letters; a week never used opens its own; and its place is Pending until the read lands", async () => {
    seedTroubled()
    daemon.set({ readDelay: { "api/analytics": 1500 } })
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const heading = headingOf(page)
      const refresh = refreshButton(page)
      await refresh.waitFor()
      const before = (await refresh.boundingBox()).x
      const reading = heading.getByRole("status", { name: "Loading history…" })
      await reading.waitFor()
      assert.equal(await shownWords(reading), "7d", "while it is read, 7d stands with a skeleton the strip's width and a spinner where the count goes")
      assert.equal(Math.round((await reading.locator("[data-slot=skeleton]").boundingBox()).width), 100)
      await reading.locator("[data-slot=spinner]").waitFor()
      await weekButton(page).waitFor()
      assert.equal((await refresh.boundingBox()).x, before, "nothing moves when it lands")
      const strip = await weekButton(page).evaluate((el) => {
        const line = el.querySelector("[data-slot=week-strip]")
        const label = line.previousElementSibling
        return { width: line.getBoundingClientRect().width, gap: line.getBoundingClientRect().left - label.getBoundingClientRect().right, label: label.textContent }
      })
      assert.deepEqual(strip, { width: 100, gap: 8, label: "7d" }, "a muted 7d and the 100 px strip beside it")
      await weekButton(page).hover()
      await card(page).locator("[data-slot=chart-readout]").waitFor()
      const counts = await card(page).locator("[data-slot=chart-key]").evaluateAll((all) => all.map((k) =>
        `${k.querySelector(".border-dashed") ? "¦" : k.querySelector(".bg-muted-foreground") ? "—" : " "}${k.innerText.replace(/\s+/g, " ").trim()}`))
      assert.deepEqual(counts, ["¦Failovers 2", "—In use 2h"], "each count after the mark it counts, In use rounded down")
      assert.equal(await readoutOf(card(page)), "7d Failovers 2 In use 2h", "at rest the readout reads the week")
      const letters = await card(page).locator("[data-slot=day-letter]").evaluateAll((all) => all.map((t) => (t.classList.contains("font-semibold") ? `*${t.textContent}` : t.textContent)).join(" "))
      assert.match(letters, /^(\w\w ){6}\*\w\w$/, `seven days across, today last and bold: ${letters}`)
      assert.equal(new Set(letters.replace("*", "").split(" ")).size, 7, "each told apart from the others")
      assert.equal(await card(page).locator("[data-slot=week-failover]").count(), 2, "a dashed line at each six hours with a failover")
      assert.match(await weekPlace(page, { failover: 0 }), /^\w{3} \d\d:\d\d–\d\d:\d\d Failovers 1 In use 15m$/, "its six hours, then its failovers and its time in use")
      const band = await card(page).locator("[data-slot=week-cursor]").evaluate((r) => Number(r.getAttribute("height")))
      assert.equal(band, 44, "the band runs through the day letters")
      assert.match(await weekPlace(page, 2), /^\w{3} 00:00–06:00 Failovers 0 In use 0m$/, "six hours with nothing in them: their hours and nothing counted")
      await page.mouse.move(0, 0)
      daemon.set({ readDelay: {} })
      await page.goto(daemon.url + "sources/unreported")
      const bare = headingOf(page).getByRole("button", { name: "No failovers today, not in use" })
      await bare.hover()
      await card(page).locator("[data-slot=chart-readout]").waitFor()
      assert.equal(await readoutOf(card(page)), "7d Failovers 0 In use 0m", "a week never used opens its card too")
      assert.equal(await card(page).locator("[data-slot=day-letter]").count(), 7, "over its seven days")
    } finally {
      await close()
    }
  })

  test("17. in Dubai at 00:05 and Denver at 14:00, the week's strip is 100 px for a source of any age, six whole days 2 px apart, then today ending at the read, each edge on a whole pixel, and the count 8 px after it", async () => {
    const zone = process.env.TZ
    const strip = (page) => weekButton(page).evaluate((el) => {
      const svg = el.querySelector("[data-slot=week-strip]")
      const days = [...svg.querySelectorAll("rect:not([data-slot])")].map((r) => [Number(r.getAttribute("x")), Number(r.getAttribute("width"))])
      const runs = [...svg.querySelectorAll("[data-slot=week-run]")].map((r) => [Number(r.getAttribute("x")), Number(r.getAttribute("width"))])
      const lines = [...svg.querySelectorAll("[data-slot=week-failover]")].map((l) => Number(l.getAttribute("x1")))
      const day = new Date(); const since = Date.now() - day.setHours(0, 0, 0, 0)
      /* Today's hairline is as long as today has been, so in its first minutes it has no pixel and isn't drawn. */
      const start = Math.round(6 * (88 / 7 + 2))
      const [before, today] = [days.filter(([x]) => x < start), days.filter(([x]) => x >= start)]
      const end = today.length === 1 && today[0][0] === start ? today[0][0] + today[0][1] : start
      return {
        width: Math.round(svg.getBoundingClientRect().width), days: before.length, whole: [...days.flat(), ...runs.flat(), ...lines.map((x) => x - 0.5)].every(Number.isInteger), runs: runs.every(([, w]) => w >= 1),
        today: today.length <= 1 && Math.abs(end - Math.round(start + (since / 86_400_000) * (88 / 7))) <= 1, usedToday: runs.some(([x]) => x >= start),
        countGap: Math.round(svg.nextElementSibling.getBoundingClientRect().left - svg.getBoundingClientRect().right), count: svg.nextElementSibling.textContent,
      }
    })
    try {
      for (const [tz, h, m] of [["Asia/Dubai", 0, 5], ["America/Denver", 14, 0]]) {
        process.env.TZ = tz
        const now = new Date(2026, 10, 20, h, m).getTime()
        const label = `${tz} at ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
        const t = seedTroubled(now)
        const today = new Date(now).setHours(0, 0, 0, 0)
        daemon.set({
          sources: new Map(t.sources.map((x) => [x.id, x.id === "unlimited" ? { ...x, addedAt: new Date(Math.max(today, now - 3600e3)).toISOString() } : x])),
          analytics: (...args) => {
            const all = t.analytics(...args).filter((b) => b.source !== "unlimited")
            const lineage = t.servers.find((s) => s.source === "unlimited").id
            const [from, to] = args
            const at = Math.floor(Math.max(today, now - 1000) / 900e3) * 900e3
            return at >= from && at < to ? [...all, { ...all[0], start: new Date(at).toISOString(), source: "unlimited", lineage, forcedSwitchAways: 8, incidents: 8, servedSeconds: 600 }] : all
          },
        })
        const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "dark", timezoneId: tz })
        try {
          await context.clock.install({ time: now })
          const page = await context.newPage()
          page.setDefaultTimeout(10_000)
          await page.goto(daemon.url + "sources/unlimited")
          await weekButton(page).waitFor()
          assert.deepEqual(await strip(page), { width: 100, days: 6, whole: true, runs: true, today: true, usedToday: true, countGap: 8, count: "8" }, `${label}: a source added today, the whole week, the days before it bare, today's use drawn, its count right after the strip`)
          await page.goto(daemon.url + "sources/soon")
          await weekButton(page).waitFor()
          assert.deepEqual(await strip(page), { width: 100, days: 6, whole: true, runs: true, today: true, usedToday: false, countGap: 8, count: "9" }, `${label}: a full week's, the same`)
        } finally {
          await context.close()
        }
      }
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  test("17. in Kolkata at 00:20, the week's letters are the seven local days ending today, today's bold, and a failover's tooltip names its local six hours", async () => {
    const zone = process.env.TZ
    const aurora = daemon.source("aurora")
    const bucket = (start) => ({ start: new Date(start).toISOString(), source: "aurora", lineage: "l-ams", country: "NL", uploaded: 0, downloaded: 0, probeSuccesses: 0, probeAttempts: 0, wanExcluded: 0, unknown: 0,
      pingMedianMs: null, pingP95Ms: null, newConnectionMedianMs: null, forcedSwitchAways: 2, servedSeconds: 600, incidents: 2, managementTrafficIncluded: false })
    const hour = (t) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    try {
      const tz = "Asia/Kolkata"
      process.env.TZ = tz
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light", timezoneId: tz })
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(10_000)
        const [h, m] = [0, 20]
        const now = new Date(2026, 10, 17, h, m).getTime()
        const failover = Math.floor((now - 26 * 3600e3) / 900e3) * 900e3
        const start = new Date(failover).setHours(Math.floor(new Date(failover).getHours() / 6) * 6, 0, 0, 0)
        const end = new Date(start).setHours(new Date(start).getHours() + 6)
        const label = `${tz} at ${hour(now)}`
        daemon.set({ sources: new Map([["aurora", { ...aurora, addedAt: null }]]), analytics: () => [bucket(failover)] })
        await context.clock.setFixedTime(now)
        await page.goto(daemon.url + "sources/aurora")
        await weekButton(page).hover()
        await card(page).locator("[data-slot=day-letter]").first().waitFor()
        const letters = await card(page).locator("[data-slot=day-letter]").evaluateAll((all) => all.map((t) => (t.classList.contains("font-semibold") ? `*${t.textContent}` : t.textContent)))
        const days = [6, 5, 4, 3, 2, 1, 0].map((n) => { const d = new Date(now); d.setDate(d.getDate() - n); return `${n === 0 ? "*" : ""}${d.toLocaleDateString("en-US", { weekday: "short" }).slice(0, 2)}` })
        assert.deepEqual(letters, days, `${label}: the seven local days ending today`)
        const words = `${new Date(start).toLocaleDateString("en-US", { weekday: "short" })} ${hour(start)}–${hour(end)}`
        assert.equal(await weekPlace(page, { failover: 0 }), `${words} Failovers 2 In use 15m`, `${label}: its local six hours`)
        await page.mouse.move(0, 0)
      } finally {
        await context.close()
      }
    } finally {
      if (zone === undefined) delete process.env.TZ
      else process.env.TZ = zone
    }
  })

  test("17. the week ends at the moment its read was answered: as the page's clock runs on within six hours, today's line and its hours to hover stay where the read left them", async () => {
    seedTroubled()
    const morning = new Date(); morning.setHours(7, 0, 0, 0)
    const { page, close } = await open("sources/steady", { width: 1280, clock: morning.getTime() })
    const today = () => card(page).locator("[data-slot=chart] svg rect:not([data-slot])").last().evaluate((r) => Number(r.getAttribute("x")) + Number(r.getAttribute("width")))
    try {
      await weekButton(page).hover()
      await card(page).locator("[data-slot=chart-readout]").waitFor()
      const read = await today()
      await page.clock.runFor(4 * 3600e3)
      await page.mouse.move(0, 0)
      await page.waitForTimeout(400)
      await weekButton(page).hover()
      await card(page).locator("[data-slot=chart-readout]").waitFor()
      assert.equal(await today(), read, "today's line ends where the read was answered, four hours ago by the page's clock")
      assert.match(await weekPlace(page, 287), /^\w{3} 06:00–12:00 /, "the last place to hover is the one the read was answered in")
    } finally {
      await close()
    }
  })

  test("17. on a phone a tap on the week card's line reads its place and keeps it after the finger lifts, and closing the card returns to 7d", async () => {
    seedTroubled()
    const { page, close } = await open("sources/steady", { width: 390, touch: true })
    try {
      await weekButton(page).tap()
      await card(page).locator("[data-slot=chart-readout]").waitFor()
      const window = () => card(page).locator("[data-slot=chart-window]").innerText()
      const box = await card(page).locator("[data-slot=chart] svg").first().boundingBox()
      const x = Number(await card(page).locator("[data-slot=week-failover]").first().getAttribute("x1"))
      await page.touchscreen.tap(box.x + (x * box.width) / 288, box.y + 6)
      await until(async () => (await window()) !== "7d", "a tap reads its place")
      const read = await readoutOf(card(page))
      assert.match(read, /^\w{3} \d\d:\d\d–\d\d:\d\d Failovers 1 In use 15m$/)
      await page.waitForTimeout(600)
      assert.equal(await readoutOf(card(page)), read, "the place stays after the finger lifts, and the card with it")
      await page.touchscreen.tap(box.x + (x * box.width) / 288, box.y + 6)
      await page.waitForTimeout(600)
      assert.equal(await readoutOf(card(page)), read, "a second tap on the same place reads it still")
      const first = await window()
      await page.touchscreen.tap(box.x + ((x - 60) * box.width) / 288, box.y + 6)
      await until(async () => ![first, "7d"].includes(await window()), "a tap on another place reads that place")
      await page.waitForTimeout(600)
      assert.ok(![first, "7d"].includes(await window()), "and keeps it")
      await page.getByRole("table", { name: "Servers" }).tap({ position: { x: 10, y: 10 } })
      await until(async () => (await page.locator("[data-radix-popper-content-wrapper]").count()) === 0, "a tap elsewhere closes the card")
      await weekButton(page).tap()
      await card(page).locator("[data-slot=chart-readout]").waitFor()
      assert.equal(await window(), "7d", "opened again, it reads the week")
    } finally {
      await close()
    }
  })

  test("17. on a phone a tap inside the week card off its line, on its window, its legend or its edge, keeps it open and returns it to 7d and the week's figures, and a tap outside closes it", async () => {
    seedTroubled()
    const { page, close } = await open("sources/steady", { width: 390, touch: true })
    try {
      await weekButton(page).tap()
      await card(page).locator("[data-slot=chart-readout]").waitFor()
      const week = await readoutOf(card(page))
      assert.match(week, /^7d Failovers \d+ In use \S+$/)
      const box = await card(page).locator("[data-slot=chart] svg").first().boundingBox()
      const x = Number(await card(page).locator("[data-slot=week-failover]").first().getAttribute("x1"))
      const edge = await card(page).locator("> *").boundingBox()
      for (const [what, tap] of [
        ["its window", () => card(page).locator("[data-slot=chart-window]").tap()],
        ["its legend", () => card(page).locator("[data-slot=chart-legend]").tap()],
        ["its edge", () => page.touchscreen.tap(edge.x + 3, edge.y + edge.height - 3)],
      ]) {
        await page.touchscreen.tap(box.x + (x * box.width) / 288, box.y + 6)
        await until(async () => (await readoutOf(card(page))) !== week, `${what}: a tap on the line reads its place`)
        await page.waitForTimeout(100)
        await tap()
        await until(async () => (await readoutOf(card(page))) === week, `a tap on ${what} returns to 7d and the week's figures`)
        await page.waitForTimeout(600)
        assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 1, `the card stays open after a tap on ${what}`)
        assert.equal(await readoutOf(card(page)), week)
      }
      await page.getByRole("table", { name: "Servers" }).tap({ position: { x: 10, y: 10 } })
      await until(async () => (await page.locator("[data-radix-popper-content-wrapper]").count()) === 0, "a tap outside closes the card")
    } finally {
      await close()
    }
  })

  test("17. while the week's card is open from the keyboard, the arrow keys on the strip move its place, and closing it returns to 7d", async () => {
    seedTroubled()
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      await weekButton(page).focus()
      await card(page).locator("[data-slot=chart-readout]").waitFor()
      const window = () => card(page).locator("[data-slot=chart-window]").innerText()
      await page.keyboard.press("ArrowLeft")
      await until(async () => (await window()) !== "7d", "ArrowLeft from the week takes the last place")
      const last = await window()
      await page.keyboard.press("ArrowLeft")
      await until(async () => (await window()) !== last, "and moves on")
      await page.keyboard.press("End")
      await until(async () => (await window()) === last, "End takes the last again")
      assert.equal(await card(page).locator("[data-slot=week-cursor]").count(), 1, "its band stands on the line")
      await page.keyboard.press("Escape")
      await until(async () => (await page.locator("[data-radix-popper-content-wrapper]").count()) === 0, "Esc closes the card")
      await weekButton(page).blur()
      await weekButton(page).focus()
      await card(page).locator("[data-slot=chart-readout]").waitFor()
      assert.equal(await window(), "7d", "opened again, it reads the week")
    } finally {
      await close()
    }
  })

  test("17. in a failing refresh's card each value stands 12 px after the names", async () => {
    seedTroubled()
    const { page, close } = await open("sources/soon", { width: 1280 })
    const read = async () => {
      await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => {}))))
      const rows = await rowsOf(page.locator("body"))
      const names = Math.max(...rows.map((r) => r.name))
      return { words: rows.map((r) => r.words), gaps: [...new Set(rows.map((r) => Math.round(r.value - names)))] }
    }
    try {
      await refreshButton(page).click()
      await until(async () => (await read()).words.length === 2, "the failing refresh's rows, Last worked and Next")
      assert.deepEqual((await read()).gaps, [12])
    } finally {
      await close()
    }
  })

  test("17. traffic read 3 days ago with nothing left reads its figure in trouble's colour in its card, as the heading does, with its age, and what was sent stays plain", async () => {
    seedTroubled()
    const { page, close } = await open("sources/limit", { width: 1280 })
    try {
      const traffic = headingOf(page).locator("[data-slot=source-facts] button").filter({ hasText: "left" })
      assert.equal(await toneOf(traffic.getByText("0 GB", { exact: true })), "bad", "the heading's figure is red")
      await traffic.hover()
      await card(page).getByText("3d ago", { exact: true }).waitFor()
      assert.equal(await card(page).locator("svg.lucide-history").count(), 1, "the age beside the history sign")
      assert.equal(await toneOf(card(page).getByText(/^0 \/ 100 GB$/)), "bad", "the figure in the card is red too")
      assert.equal(await toneOf(card(page).getByText("10.0 GB", { exact: true })), "plain")
    } finally {
      await close()
    }
  })

  test("17. a week the page can't read keeps 7d and the muted mark in its place, whose card holds the read's reason muted and Retry on one line, and the dot and the list carry no failover trouble", async () => {
    seedTroubled()
    daemon.set({ analyticsFails: true })
    const { page, close } = await open("sources/soon", { width: 1280 })
    try {
      const mark = headingOf(page).getByRole("button", { name: "The week: HTTP 502", exact: true })
      await mark.waitFor()
      assert.equal(await shownWords(mark), "7d")
      assert.equal(await mark.locator("svg.lucide-circle-x").count(), 1, "the muted mark in the strip's place")
      assert.equal(Math.round((await mark.locator("svg.lucide-circle-x").locator("..").boundingBox()).width), 100, "which keeps the strip's 100px, so the heading doesn't move")
      assert.equal(await toneOf(mark), "muted", "no red")
      await mark.click()
      const retry = card(page).getByRole("button", { name: "Retry" })
      await retry.waitFor()
      assert.equal((await card(page).innerText()).replace(/\s+/g, " ").trim(), "HTTP 502 Retry")
      const reason = card(page).getByText("HTTP 502", { exact: true })
      assert.equal(await toneOf(reason), "muted", "the reason muted, as every failed read's")
      const [said, button] = [await reason.boundingBox(), await retry.boundingBox()]
      assert.ok(Math.abs((said.y + said.height / 2) - (button.y + button.height / 2)) < 2 && button.x > said.x + said.width, "Retry beside the reason, on its line")
      assert.equal(await shownWords(nav(page).locator('a[href$="/sources/soon"]')), "Soon 3 Expires in 3d · 5.0 GB left · Refresh failing", "the list counts no failovers")
      daemon.set({ analyticsFails: false })
      await retry.click()
      await weekButton(page).waitFor()
    } finally {
      await close()
    }
  })

  test("17. a source's failovers are its week's, whatever its slots point at, alike in its words, its marks, its dot and the list", async () => {
    const t = seedTroubled()
    const rule = { sources: { not: false, values: ["steady"] }, countries: { not: false, values: [] }, protocols: { not: false, values: [] }, include: "", exclude: "", box: null }
    daemon.set({
      sources: new Map(t.sources.map((x) => [x.id, x.id === "steady" ? { ...x, moves7d: 0 } : x])),
      groups: new Map([["from-steady", { ...groupView("from-steady", 1, { name: "From Steady", members: rule }, [], t.servers), moves7d: 7 }]]),
      analytics: (...args) => {
        const all = t.analytics(...args)
        const first = all.find((b) => b.source === "steady")
        return all.map((b) => (b.source === "steady" ? { ...b, forcedSwitchAways: b === first ? 7 : 0 } : b))
      },
    })
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const heading = headingOf(page)
      const week = weekButton(page)
      await week.waitFor()
      assert.equal(await week.getAttribute("aria-label"), "7d: 7 failovers in the last 7 days, in use on 5 of them")
      assert.equal(await shownWords(week), "7d 7", "the count follows the strip")
      assert.ok((await week.getAttribute("aria-label")).replace(/[:.,]/g, "").toLowerCase().includes((await shownWords(week)).toLowerCase()), "troubled 7d label contains its visible text")
      assert.equal(await toneOf(week.getByText("7", { exact: true })), "warn")
      assert.equal(await toneOf(week.getByText("7d", { exact: true })), "muted")
      await heading.getByRole("img", { name: "7 failovers in 7d", exact: true }).waitFor()
      await week.hover()
      assert.match(await weekPlace(page, { failover: 0 }), /^\w{3} \d\d:\d\d–\d\d:\d\d Failovers 7 /, "its card's six hours")
      const entry = nav(page).locator('a[href$="/sources/steady"]')
      await until(async () => (await shownWords(entry)) === "Steady 3 7 failovers in 7d", "the list says it as the heading does")
      assert.match(await entry.locator("[aria-hidden] > .rounded-full").getAttribute("class"), /bg-warning/, "its dot amber, drawn beside the words that say it")
    } finally {
      await close()
    }
  })

  test("17. until the week is read, the dot and the list count no failovers, so they never show the daemon's own count first", async () => {
    const t = seedTroubled()
    daemon.set({ sources: new Map(t.sources.map((x) => [x.id, x.id === "steady" ? { ...x, moves7d: 30 } : x])), readDelay: { "api/analytics": 1500 } })
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const entry = nav(page).locator('a[href$="/sources/steady"]')
      await entry.waitFor()
      const seen = new Set()
      const look = async () => seen.add(`${await shownWords(entry)} ${await entry.getByRole("img", { name: /^(Online|Unstable|Offline)$/ }).getAttribute("aria-label")} ${await headingOf(page).getByRole("img", { name: /^(Online|Unstable|Offline)$/ }).getAttribute("aria-label")}`)
      await look()
      while (!(await weekButton(page).isVisible())) await look()
      await look()
      assert.deepEqual([...seen], ["Steady 3 Online Online"], "before and after the week lands")
    } finally {
      await close()
    }
  })

  test("17. an open tab's week takes in each cell as the clock passes it", async () => {
    seedTroubled()
    const next = new Date().setHours(Math.floor(new Date().getHours() / 6) * 6 + 6, 0, 0, 0)
    const used = {
      start: new Date(next).toISOString(), source: "steady", lineage: "steady-1", country: "DE", uploaded: 0, downloaded: 0, probeSuccesses: 0, probeAttempts: 0, wanExcluded: 0, unknown: 0,
      pingMedianMs: null, pingP95Ms: null, newConnectionMedianMs: null, forcedSwitchAways: 0, servedSeconds: 3600, incidents: 0, managementTrafficIncluded: false,
    }
    daemon.set({ analytics: (from, to) => [used].filter((b) => Date.parse(b.start) >= from && Date.parse(b.start) < to) })
    const { page, close } = await open("sources/steady", { width: 1280, clock: true })
    try {
      const week = weekButton(page)
      assert.equal(await week.getAttribute("aria-label"), "7d: No failovers in the last 7 days, not in use")
      assert.ok((await week.getAttribute("aria-label")).toLowerCase().includes((await shownWords(week)).toLowerCase()), "7d label contains its visible text")
      await page.clock.fastForward(next + 3600e3 - (await page.evaluate(() => Date.now())))
      await until(async () => (await week.getAttribute("aria-label").catch(() => "")) === "7d: No failovers in the last 7 days, in use on 1 of them", "the cell the clock passed, with no reload")
    } finally {
      await close()
    }
  })

  test("17. an expiry a year or more away, a provider's never, is shown nowhere: not in the heading, its cards or the settings", async () => {
    seedTroubled()
    const { page, close } = await open("sources/unlimited", { width: 1280 })
    try {
      const heading = headingOf(page)
      await weekButton(page).waitFor()
      assert.doesNotMatch(await heading.innerText(), /Expire/)
      await page.getByRole("button", { name: "Settings for Unlimited" }).click()
      const settings = page.getByRole("dialog", { name: "Settings" })
      await settings.getByLabel("URL", { exact: true }).waitFor()
      assert.doesNotMatch(await settings.innerText(), /Expire|20[0-9][0-9]/, "no date in the settings")
    } finally {
      await close()
    }
  })

  test("17. Refresh's hover is two rows, Next and how often as Settings writes it, or Refresh Off while paused, each value 12 px after the names", async () => {
    seedTroubled()
    const { page, close } = await open("sources/unlimited", { width: 1280 })
    /* Every line of the card, a nameless one too, since only named lines are rows. */
    const lines = () => card(page).locator("> *").evaluate((el) => [...el.children]
      .map((line) => (line.dataset.slot === "row" ? [...line.children] : [line]).map((part) => part.textContent).join(" ").trim()), null, { timeout: 500 }).catch(() => [])
    try {
      const refresh = refreshButton(page)
      await refresh.focus()
      await until(async () => (await lines()).join("|") === "Next in 3h|Refresh every 6h", "when it runs next and how often")
      const rows = await rowsOf(page.locator("body"))
      assert.deepEqual(rows.map((r) => Math.round(r.value - Math.max(...rows.map((x) => x.name)))), [12, 12], "each value 12 px after the names' column")
      assert.equal(await toneOf(card(page).getByText("Next", { exact: true })), "muted", "the names muted")
      assert.equal(await toneOf(card(page).getByText("every 6h", { exact: true })), "plain", "the values plain")
      await refresh.blur()
      const x = daemon.source("unlimited")
      const at = (seconds, paused = false, suggested = null) => daemon.set({ sources: new Map(daemon.sources().map((y) => [y.id, y.id === "unlimited"
        ? { ...x, origin: { ...x.origin, refreshEverySeconds: seconds, paused, provider: { ...x.origin.provider, suggestedRefreshSeconds: suggested } } } : y])) })
      at(86_400)
      await page.reload()
      await refresh.focus()
      await until(async () => (await lines()).at(-1) === "Refresh every 24h", "a day as Settings writes it")
      await refresh.blur()
      at(0, false, 43_200)
      await page.reload()
      await refresh.focus()
      await until(async () => (await lines()).at(-1) === "Refresh every 12h", "none of its own: the provider's")
      await refresh.blur()
      at(x.origin.refreshEverySeconds, true)
      await page.reload()
      await refresh.focus()
      await until(async () => (await lines()).join("|") === "Refresh Off", "paused: Refresh Off alone")
    } finally {
      await close()
    }
  })

  test("17. a mark keeps its colour in every state of the button it stands in: Refresh's amber sign at rest, hovered, pressed, open, focused and while its Retry runs", async () => {
    seedTroubled()
    const { page, close } = await open("sources/soon", { width: 1280 })
    try {
      const refresh = refreshButton(page)
      const sign = refresh.locator("svg").first()
      await until(async () => (await shownWords(refresh)) === "6h ago", "the failing button")
      const tones = async () => [await toneOf(sign), await toneOf(refresh.getByText("6h ago"))].join(" ")
      assert.equal(await tones(), "warn warn", "at rest")
      await refresh.hover()
      assert.equal(await tones(), "warn warn", "hovered")
      await page.mouse.down()
      assert.equal(await tones(), "warn warn", "pressed")
      await page.mouse.up()
      await until(async () => (await refresh.getAttribute("aria-expanded")) === "true", "its card open")
      assert.equal(await tones(), "warn warn", "open")
      await page.keyboard.press("Escape")
      await refresh.focus()
      assert.equal(await tones(), "warn warn", "focused")
      await page.route((url) => url.pathname.endsWith("/api/sources/soon/refresh"), () => {})
      await refresh.click()
      await card(page).getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => refresh.isDisabled(), "Refresh waits while its Retry runs")
      assert.equal(await toneOf(refresh.locator("svg").first()), "warn", "its sign stays amber while its Retry runs")
    } finally {
      await close()
    }
  })

  test("17. one press is one Pending: the way pressed spins, and every other way into the same refresh or read waits at half strength, with no spinner and no press", async () => {
    const spins = (button) => button.locator("[data-slot=spinner]").count()
    const waits = async (button, what) => {
      assert.equal(await button.isDisabled(), true, `${what} takes no press`)
      assert.equal(await spins(button), 0, `${what} doesn't spin`)
      await until(async () => (await button.evaluate((el) => getComputedStyle(el).opacity)) === "0.5", `${what} at half strength`)
    }
    const hold = (page, path) => page.route((url) => url.pathname.endsWith(path), () => {})
    const t = seedTroubled()
    {
      const { page, close } = await open("sources/soon", { width: 1280 })
      try {
        await hold(page, "/api/sources/soon/refresh")
        const refresh = refreshButton(page)
        await until(async () => (await shownWords(refresh)) === "6h ago", "the failing button")
        await refresh.click()
        const retry = card(page).getByRole("button", { name: "Retry", exact: true })
        await retry.click()
        await until(async () => (await spins(retry)) === 1, "Refresh's card's Retry, pressed, spins")
        await waits(refresh, "the heading's Refresh")
        assert.equal(await refresh.locator("svg[data-fault=warn]").count(), 1, "it keeps its fault mark while waiting")
        assert.equal(await refresh.locator("svg.lucide-refresh-cw").count(), 0, "no second icon beside it")
      } finally {
        await close()
      }
    }
    {
      const { page, close } = await open("sources/broken", { width: 1280 })
      try {
        await hold(page, "/api/sources/broken/refresh")
        const retry = page.locator("[data-slot=empty]").getByRole("button", { name: "Retry", exact: true })
        await retry.click()
        await until(async () => (await spins(retry)) === 1, "the Retry in the table's place, pressed, spins")
        await waits(refreshButton(page), "the heading's Refresh")
      } finally {
        await close()
      }
    }
    const hourAgo = new Date(Date.now() - 3600e3).toISOString()
    daemon.set({ sources: new Map(t.sources.map((x) => [x.id, x.id === "new" ? { ...x, origin: { ...x.origin, fetch: { ...x.origin.fetch, checkedAt: hourAgo, updatedAt: hourAgo } } } : x])) })
    for (const pressed of ["block", "heading"]) {
      const { page, close } = await open("sources/new", { width: 1280 })
      try {
        await hold(page, "/api/sources/new/refresh")
        const [block, heading] = [page.locator("[data-slot=empty]").getByRole("button", { name: "Refresh", exact: true }), refreshButton(page)]
        const [press, other] = pressed === "block" ? [block, heading] : [heading, block]
        await press.click()
        await until(async () => (await spins(press)) === 1, `the ${pressed} Refresh, pressed, spins`)
        await waits(other, `the ${pressed === "block" ? "heading's" : "table's place's"} Refresh`)
      } finally {
        await close()
      }
    }
    daemon.set({ readFails: { "api/servers": 10 } })
    for (const pressed of ["row", "list"]) {
      const { page, close } = await open("servers", { width: 1280 })
      try {
        const row = page.locator("[data-slot=table-line]").getByRole("button", { name: "Retry" })
        await row.waitFor()
        await page.route("**/api/servers?*", () => {})
        const mark = nav(page).getByRole("button", { name: "All servers: HTTP 502", exact: true })
        if (pressed === "row") await row.click()
        await mark.click()
        const inCard = card(page).getByRole("button", { name: "Retry" })
        if (pressed === "list") await inCard.click()
        const [press, other] = pressed === "row" ? [row, inCard] : [inCard, row]
        await until(async () => (await spins(press)) === 1, `the server list's Retry in the ${pressed}, pressed, spins`)
        await waits(other, `its Retry in the ${pressed === "row" ? "list's card" : "page's row"}`)
      } finally {
        await close()
      }
    }
  })

  test("17. a failed read has one form wherever it stands: its reason muted, or in its amber Refresh's tone, and Retry the outline button in full ink, in a page's row, the week's card, Refresh's card and the empty block", async () => {
    seedTroubled()
    const { page, close } = await open("sources/soon", { width: 1280 })
    const form = async (place, where, tone = "muted") => {
      const retry = place.getByRole("button", { name: "Retry", exact: true })
      await retry.waitFor()
      const reason = place.getByText(/^(HTTP \d+|Timeout)$/).first()
      assert.deepEqual([await toneOf(reason), await toneOf(retry)], [tone, "plain"], `${where}: the reason ${tone}, Retry in full ink`)
    }
    try {
      await refreshButton(page).click()
      await form(card(page), "Refresh's card", "warn")
      await page.keyboard.press("Escape")
      await page.goto(daemon.url + "sources/broken")
      await form(page.locator("main [data-slot=empty]"), "the empty block")
      daemon.set({ analyticsFails: true })
      await page.goto(daemon.url + "sources/soon")
      await headingOf(page).getByRole("button", { name: /^The week: / }).click()
      await form(card(page), "the week's card")
      daemon.set({ readFails: { "api/servers": 10 } })
      await page.goto(daemon.url + "servers")
      await form(page.locator("main [data-slot=table-line]"), "a page's row")
    } finally {
      await close()
    }
  })

  test("17. a failing refresh is its sign and the last good list's age in amber, and opens why: the reason, its rows and Retry, with the User-Agents beside it on a 401, 403 or 404", async () => {
    seedTroubled()
    const { page, close } = await open("sources/soon", { width: 1280 })
    try {
      const why = page.getByRole("dialog")
      const refresh = refreshButton(page)
      await until(async () => (await shownWords(refresh)) === "6h ago", "the button's age is the last good list's")
      assert.equal(await refresh.getAttribute("aria-label"), "Refresh, 6h ago, failing", "its name says the age it shows")
      assert.equal(await toneOf(refresh.getByText("6h ago")), "warn")
      assert.equal(await toneOf(refresh.locator("svg[data-fault=warn]")), "warn", "its fault mark is amber")
      assert.equal(await refresh.locator("svg.lucide-refresh-cw").count(), 0, "single icon on failing Refresh")
      await refresh.click()
      assert.equal(await failureOf(why), "HTTP 503 | Last worked 6h ago | Next in 3h", "three failures, and no count of them")
      assert.equal(await why.getByRole("combobox").count(), 0, "a 503 offers no User-Agent")
      await page.mouse.move(0, 0)
      await page.keyboard.press("Escape")
      await why.waitFor({ state: "detached" })
      assert.equal(await refresh.evaluate((el) => el === document.activeElement), true, "Esc gives the keys back to Refresh")
      await page.waitForTimeout(300)
      assert.equal(await card(page).count(), 0, "and its peek stays shut: the keys coming back aren't the reader reaching it")
      await refresh.click()
      await why.getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => requests("POST", "api/sources/soon/refresh").length === 1, "Retry refreshes")
      assert.equal(requests("POST", "api/sources/soon/refresh")[0].body, "", "with no agent offered, the refresh carries none")
      await page.keyboard.press("Escape")
      await page.goto(daemon.url + "sources/broken")
      const block = page.locator("main [data-slot=empty]")
      assert.equal(await failureOf(block), "Timeout | Last worked — | Next in 3h", "listing no servers, in the table's place")
      assert.equal(await toneOf(block.getByText("—", { exact: true })), "muted", "never worked: the muted dash")
      assert.equal(await shownWords(refreshButton(page)), "", "never worked: the sign alone")
      await page.keyboard.press("Escape")
      await page.goto(daemon.url + "sources/limit")
      await refreshButton(page).click()
      assert.equal(await failureOf(why), "HTTP 404 | Last worked 6h ago | Next in 3h")
      assert.doesNotMatch(await why.innerText(), /try another|Settings/)
      await why.getByRole("combobox", { name: "User-Agent" }).click()
      await page.getByRole("option", { name: "Hiddify/2.5.7" }).click()
      await why.getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => requests("POST", "api/sources/limit/refresh").length === 1, "Retry refreshes")
      assert.deepEqual(JSON.parse(requests("POST", "api/sources/limit/refresh")[0].body), { userAgent: "Hiddify/2.5.7" }, "the refresh carries the agent shown")
      assert.equal(daemon.source("limit").origin.userAgent, "Hiddify/2.5.7", "and the daemon stored it")
      assert.equal(requests("PUT", "api/sources/limit").length, 0, "in one write: no save of the source")
    } finally {
      await close()
    }
  })

  for (const width of [1280, 390]) {
    test(`23. at ${width}, a failing source that lists no servers holds its failure and Retry once, in its table's place: its heading's Refresh stays amber, refreshes at a press and opens no card`, async () => {
      seedTroubled()
      const { page, close } = await open("sources/broken", { width, touch: width < 768 })
      try {
        const block = page.locator("main [data-slot=empty]")
        const retry = block.getByRole("button", { name: "Retry", exact: true })
        await retry.waitFor()
        const refresh = refreshButton(page)
        assert.equal(await refresh.getAttribute("aria-label"), "Refresh failing")
        assert.equal(await toneOf(refresh.locator("svg[data-fault=warn]")), "warn", "its fault mark amber")
        assert.equal(await refresh.locator("svg.lucide-refresh-cw").count(), 0, "single icon on failing Refresh")
        if (width >= 768) {
          await refresh.hover()
          await until(async () => (await card(page).innerText().catch(() => "")).replace(/\s+/g, " ") === "Next in 3h Refresh every 6h", "its hover, when it runs next and how often, as a working Refresh's")
          await page.mouse.move(0, 0)
          await card(page).waitFor({ state: "detached" })
        }
        const path = "/api/sources/broken/refresh"
        await page.route((url) => url.pathname.endsWith(path), () => {})
        const sent = page.waitForRequest((r) => r.method() === "POST" && new URL(r.url()).pathname.endsWith(path), { timeout: 2000 })
        if (width < 768) await refresh.tap()
        else await refresh.click()
        assert.equal((await sent).postData() ?? "", "", "a press refreshes, with the stored agent")
        await until(async () => (await refresh.locator("[data-slot=spinner]").count()) === 1, "the heading's Refresh, pressed, spins")
        assert.equal(await retry.isDisabled(), true, "the table's place's Retry waits")
        assert.equal(await page.getByRole("dialog").count(), 0, "no card opened")
        assert.equal(await page.getByRole("button", { name: "Retry", exact: true }).count(), 1, "one Retry on the page")
      } finally {
        await close()
      }
    })
  }

  test("23. a failing refresh's Last worked is heard as what it is, its dash as never or as not known, and seen as before", async () => {
    const t = seedTroubled()
    const { page, close } = await open("sources/broken", { width: 1280 })
    const heard = async (place) => (await place.locator("[data-slot=rows]").ariaSnapshot()).replace(/\s+/g, " ")
    try {
      const block = page.locator("main [data-slot=empty]")
      await block.locator("[data-slot=rows]").waitFor()
      assert.match(await heard(block), /Last worked never Next in 3h/, "a source no refresh ever worked for")
      assert.doesNotMatch(await heard(block), /—/)
      assert.equal(await failureOf(block), "Timeout | Last worked — | Next in 3h", "seen: the dash")
      const why = page.getByRole("dialog")
      await page.goto(daemon.url + "sources/soon")
      await until(async () => (await shownWords(refreshButton(page))) === "6h ago", "the failing button")
      await refreshButton(page).click()
      assert.equal(await failureOf(why), "HTTP 503 | Last worked 6h ago | Next in 3h")
      assert.match(await heard(why), /Last worked 6 hours ago Next in 3h/, "a known time, its units whole")
      t.refreshes.set("soon", [])
      daemon.set({ refreshes: t.refreshes, sources: new Map(t.sources.map((x) => [x.id, x.id === "soon" ? { ...x, origin: { ...x.origin, fetch: { ...x.origin.fetch, checkedAt: null } } } : x])) })
      await page.goto(daemon.url + "sources/soon")
      await refreshButton(page).click()
      assert.equal(await failureOf(why), "HTTP 503 | Last worked — | Next in 3h")
      assert.match(await heard(why), /Last worked not known Next in 3h/, "a source that worked once, with nothing left to say when")
    } finally {
      await close()
    }
  })

  /** Opens Limit's failing refresh at 1280 px and picks an agent in its card. */
  const pickAgent = async (page, agent) => {
    await refreshButton(page).click()
    const why = page.getByRole("dialog")
    await why.getByRole("combobox", { name: "User-Agent" }).click()
    await page.getByRole("option", { name: agent, exact: true }).click()
    return why
  }
  /** Holds each write to Limit, a save or a refresh, until `release` is called, and counts them. */
  const holdWrites = async (page) => {
    const held = { count: 0, release: null }
    await page.route(/\/api\/sources\/limit(\/refresh)?$/, async (route) => {
      if (route.request().method() === "GET") return route.continue()
      held.count++
      await new Promise((go) => { held.release = go })
      await route.continue()
    })
    return held
  }

  test("17. while Retry's write is out the agents and Retry are Pending and take no click, so the agent shown is the one sent and stored", async () => {
    seedTroubled()
    const { page, close } = await open("sources/limit", { width: 1280, theme: "light" })
    try {
      const held = await holdWrites(page)
      const why = await pickAgent(page, "Hiddify/2.5.7")
      const retry = why.getByRole("button", { name: "Retry", exact: true })
      const agents = why.getByRole("combobox", { name: "User-Agent" })
      await retry.click()
      await until(() => held.release, "the write is held")
      await until(async () => (await agents.isDisabled()) && (await retry.isDisabled()), "the agents and Retry are closed while the write is out")
      assert.equal(await retry.getAttribute("aria-busy"), "true", "Retry is Pending")
      assert.equal(await retry.locator("[data-slot=spinner]").count(), 1, "a spinner where Retry's sign was")
      assert.equal(await shownWords(agents), "Hiddify/2.5.7", "the agent sent stays in sight")
      await agents.click({ force: true }).catch(() => {})
      assert.equal(await page.getByRole("option", { name: "v2rayN/7.13.2" }).count(), 0, "no other agent can be picked")
      held.release()
      await until(() => requests("POST", "api/sources/limit/refresh").some((r) => r.status === 202), "the refresh lands")
      await until(async () => !(await retry.isDisabled()), "Retry opens again")
      assert.equal(held.count, 1, "one write")
      assert.equal(requests("PUT", "api/sources/limit").length, 0, "no save of the source")
      assert.equal(daemon.source("limit").origin.userAgent, "Hiddify/2.5.7")
      assert.equal(await shownWords(agents), "Hiddify/2.5.7", "the agent shown is the one stored")
    } finally {
      await close()
    }
  })

  test("17. Retry's agent is stored though another tab saved the source while its write was out, and no Settings opens", async () => {
    seedTroubled()
    const a = await open("sources/limit", { width: 1280, theme: "light" })
    const b = await open("sources/limit", { width: 1280, theme: "light" })
    try {
      const held = await holdWrites(a.page)
      const why = await pickAgent(a.page, "Hiddify/2.5.7")
      await why.getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => held.release, "A's write is held")
      await b.page.getByRole("button", { name: "Rename Limit", exact: true }).click()
      const name = headingOf(b.page).getByRole("textbox")
      await name.fill("Other tab")
      await name.press("Enter")
      await until(() => daemon.source("limit").name === "Other tab", "B saved its rename")
      held.release()
      await until(() => requests("POST", "api/sources/limit/refresh").some((r) => r.status === 202), "A's refresh lands")
      await until(() => daemon.source("limit").origin.userAgent === "Hiddify/2.5.7", "A's agent is stored")
      assert.equal(daemon.source("limit").name, "Other tab", "B's rename stays")
      await a.page.waitForTimeout(300)
      assert.equal(await a.page.getByRole("dialog", { name: "Settings" }).count(), 0, "no conflict to settle")
      assert.equal(await shownWords(why.getByRole("combobox", { name: "User-Agent" })), "Hiddify/2.5.7")
    } finally {
      await a.close()
      await b.close()
    }
  })

  test("17. a refused Retry is a toast, and the agents show the stored one again", async () => {
    seedTroubled()
    const { page, close } = await open("sources/limit", { width: 1280, theme: "light" })
    try {
      await page.route(`**${BASE}api/sources/limit/refresh`, (route) => route.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "badUserAgent", message: "A User-Agent is one line of at most 200 characters." }) }))
      const why = await pickAgent(page, "Hiddify/2.5.7")
      await why.getByRole("button", { name: "Retry", exact: true }).click()
      await page.locator("[data-sonner-toast]").filter({ hasText: "bad User-Agent" }).waitFor()
      await until(async () => (await shownWords(why.getByRole("combobox", { name: "User-Agent" }))) === "Happ/3.0.0", "the stored agent shows again")
      assert.equal(daemon.source("limit").origin.userAgent, "Happ/3.0.0")
    } finally {
      await close()
    }
  })

  test("17. Retry's agent is a draft of the open card: closing it drops a pick", async () => {
    seedTroubled()
    const { page, close } = await open("sources/limit", { width: 1280, theme: "light" })
    try {
      await pickAgent(page, "Hiddify/2.5.7")
      await page.keyboard.press("Escape")
      await page.getByRole("dialog").waitFor({ state: "detached" })
      await refreshButton(page).click()
      assert.equal(await shownWords(page.getByRole("dialog").getByRole("combobox", { name: "User-Agent" })), "Happ/3.0.0", "a pick the card closed on is gone")
      assert.equal(requests("POST", "api/sources/limit/refresh").length, 0)
    } finally {
      await close()
    }
  })

  test("17. Retry's agent is the open card's own: a refresh that works takes the card and the pick with it, and the next failure's card shows and sends the stored agent", async () => {
    const t = seedTroubled()
    const sources = new Map(t.sources.map((x) => [x.id, x]))
    const fetched = (fetch) => {
      const limit = daemon.source("limit")
      sources.set("limit", { ...limit, origin: { ...limit.origin, fetch: { ...limit.origin.fetch, ...fetch } } })
      daemon.set({ sources })
      daemon.refreshDocument("limit")
    }
    const { page, close } = await open("sources/limit", { width: 1280, theme: "light" })
    try {
      await pickAgent(page, "Hiddify/2.5.7")
      fetched({ failures: 0, failureCode: null, checkedAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
      await headingOf(page).getByRole("button", { name: /^Refresh, last worked/ }).waitFor()
      assert.equal(await page.getByRole("dialog").count(), 0, "the card went with the failure")
      fetched({ failures: 1, failureCode: "http_404", checkedAt: new Date(Date.now() + 1000).toISOString() })
      await refreshButton(page).click()
      const agents = page.getByRole("dialog").getByRole("combobox", { name: "User-Agent" })
      assert.equal(await shownWords(agents), "Happ/3.0.0", "the new failure's card shows the stored agent, not the pick its card went with")
      await page.getByRole("dialog").getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => requests("POST", "api/sources/limit/refresh").length === 1, "Retry refreshes")
      assert.deepEqual(JSON.parse(requests("POST", "api/sources/limit/refresh")[0].body), { userAgent: "Happ/3.0.0" }, "with the stored agent")
      assert.equal(daemon.source("limit").origin.userAgent, "Happ/3.0.0")
    } finally {
      await close()
    }
  })

  test("17. Retry's agent after a Retry and a Settings save is the one Settings stored, and Retry sends it", async () => {
    seedTroubled()
    const { page, close } = await open("sources/limit", { width: 1280, theme: "light" })
    try {
      const agents = page.getByRole("dialog").getByRole("combobox", { name: "User-Agent" })
      await pickAgent(page, "Hiddify/2.5.7")
      await page.getByRole("dialog").getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => daemon.source("limit").origin.userAgent === "Hiddify/2.5.7", "Retry stored its agent")
      await until(async () => !(await page.getByRole("dialog").getByRole("button", { name: "Retry", exact: true }).isDisabled()), "Retry is answered")
      assert.equal(await shownWords(agents), "Hiddify/2.5.7", "the stored agent")
      await page.keyboard.press("Escape")
      await page.getByRole("button", { name: "Settings for Limit" }).click()
      const settings = page.getByRole("dialog", { name: "Settings" })
      await settings.getByRole("button", { name: "Advanced", exact: true }).click()
      await settings.getByRole("combobox", { name: "User-Agent" }).click()
      await page.getByRole("option", { name: "v2rayN/7.13.2", exact: true }).click()
      await settings.getByRole("button", { name: "Save", exact: true }).click()
      await until(() => daemon.source("limit").origin.userAgent === "v2rayN/7.13.2", "Settings stored its agent")
      await settings.waitFor({ state: "hidden" })
      /* Retry's refresh runs, and fails again, so Refresh takes a press once more. */
      const limit = daemon.source("limit")
      daemon.set({ sources: new Map(daemon.sources().map((x) => [x.id, x.id === "limit" ? { ...limit, origin: { ...limit.origin, fetch: { ...limit.origin.fetch, checkedAt: new Date().toISOString() } } } : x])) })
      daemon.refreshDocument("limit")
      await until(async () => !(await refreshButton(page).isDisabled()), "the refresh it ran has checked")
      await refreshButton(page).click()
      assert.equal(await shownWords(agents), "v2rayN/7.13.2", "the card opened again shows the agent Settings stored")
      await page.getByRole("dialog").getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => requests("POST", "api/sources/limit/refresh").length === 2, "Retry refreshes again")
      assert.deepEqual(JSON.parse(requests("POST", "api/sources/limit/refresh")[1].body), { userAgent: "v2rayN/7.13.2" }, "with the agent shown")
      assert.equal(daemon.source("limit").origin.userAgent, "v2rayN/7.13.2", "and Settings' agent stays")
    } finally {
      await close()
    }
  })

  test("17. Retry's agent while its write is out is the one sent, whatever another tab stores, and the stored one once it is answered", async () => {
    seedTroubled()
    const a = await open("sources/limit", { width: 1280, theme: "light" })
    const b = await open("sources/limit", { width: 1280, theme: "light" })
    /* Makes A read the state again, as a return to its tab does, once it holds `agent`. */
    const readAgain = async (agent) => {
      await a.page.waitForTimeout(2_100)
      const read = a.page.waitForResponse(async (r) => r.url().endsWith("api/state") && (await r.text()).includes(`"userAgent":"${agent}"`))
      await a.page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")))
      await read
      await a.page.waitForTimeout(200)
    }
    const bRetries = async (agent) => {
      const before = requests("POST", "api/sources/limit/refresh").length
      await b.page.getByRole("dialog").getByRole("combobox", { name: "User-Agent" }).click()
      await b.page.getByRole("option", { name: agent, exact: true }).click()
      await b.page.getByRole("dialog").getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => requests("POST", "api/sources/limit/refresh").length === before + 1 && daemon.source("limit").origin.userAgent === agent, `B stored ${agent}`)
    }
    try {
      const held = await holdWrites(a.page)
      await refreshButton(a.page).click()
      const why = a.page.getByRole("dialog")
      const agents = why.getByRole("combobox", { name: "User-Agent" })
      const aRetries = async () => {
        const count = held.count
        await why.getByRole("button", { name: "Retry", exact: true }).click()
        await until(() => held.count === count + 1, "A's write is held")
      }
      const aAnswered = async (body) => {
        const before = requests("POST", "api/sources/limit/refresh").length
        held.release()
        await until(() => requests("POST", "api/sources/limit/refresh").length === before + 1, "A's refresh lands")
        assert.deepEqual(JSON.parse(requests("POST", "api/sources/limit/refresh").at(-1).body), body)
        await until(async () => !(await agents.isDisabled()), "A's Retry is answered")
      }
      await aRetries()
      await refreshButton(b.page).click()
      await bRetries("v2rayN/7.13.2")
      await readAgain("v2rayN/7.13.2")
      assert.ok(await agents.isDisabled(), "A's agents take no click while its write is out")
      assert.equal(await shownWords(agents), "Happ/3.0.0", "A shows the agent it sent, not B's")
      await aAnswered({ userAgent: "Happ/3.0.0" })
      assert.equal(await shownWords(agents), "Happ/3.0.0", "A shows the stored agent, its own")
      await agents.click()
      await a.page.getByRole("option", { name: "Hiddify/2.5.7", exact: true }).click()
      await aRetries()
      await aAnswered({ userAgent: "Hiddify/2.5.7" })
      await bRetries("v2rayN/7.13.2")
      await readAgain("v2rayN/7.13.2")
      assert.equal(await shownWords(agents), "v2rayN/7.13.2", "A's card, still open, follows the agent stored after its Retry")
    } finally {
      await a.close()
      await b.close()
    }
  })

  test("17. a failing run longer than the refreshes the daemon sends says it last worked before the oldest sent, and never takes the list's last change for a refresh that worked", async () => {
    const t = seedTroubled()
    const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString()
    const steady = daemon.source("steady")
    daemon.set({ sources: new Map(daemon.sources().map((x) => [x.id, x.id === "steady" ? { ...steady, origin: { ...steady.origin, fetch: { ...steady.origin.fetch, updatedAt: hoursAgo(24 * 30), failures: 51, failureCode: "http_503" } } } : x])) })
    const run = [...Array.from({ length: 51 }, (_, i) => ({ at: hoursAgo(6 * i), outcome: "failed", failureCode: "http_503", wanExcluded: false, added: 0, changed: 0, missing: 0 })),
      { at: hoursAgo(6 * 51), outcome: "unchanged", failureCode: null, wanExcluded: false, added: 0, changed: 0, missing: 0 }]
    t.refreshes.set("steady", run.slice(0, 50))
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const why = page.getByRole("dialog")
      await refreshButton(page).click()
      await why.getByText("12d+ ago", { exact: true }).waitFor()
      assert.match(await failureOf(why), /^HTTP 503 \| Last worked 12d\+ ago \| Next in /)
    } finally {
      await close()
    }
  })

  /** Pauses a source and sets its fetch state and its refreshes, as the daemon keeps them once its retention has deleted the oldest. */
  const retained = (id, fetch, refreshes) => {
    const t = seedTroubled()
    const x = daemon.source(id)
    daemon.set({ sources: new Map(daemon.sources().map((y) => [y.id, y.id === id ? { ...x, origin: { ...x.origin, paused: true, fetch: { ...x.origin.fetch, ...fetch } } } : y])) })
    t.refreshes.set(id, refreshes)
  }
  const hoursAgo = (h) => new Date(Date.now() - h * 3600e3).toISOString()

  test("17. an expired subscription with no servers says Expired in its heading alone, and its table's place asks for the renewal with Refresh, Account and Support, never a failing refresh's card", async () => {
    const t = seedTroubled()
    const x = daemon.source("expired")
    const provider = { ...x.origin.provider, supportUrl: "https://support.example/help", profileUrl: "https://panel.example/me" }
    daemon.set({
      catalogue: t.servers.filter((l) => l.source !== "expired"),
      sources: new Map(daemon.sources().map((y) => [y.id, y.id === "expired" ? { ...x, stored: 0, origin: { ...x.origin, provider, fetch: { ...x.origin.fetch, failures: 2, failureCode: "http_403" } } } : y])),
    })
    const { page, close } = await open("sources/expired", { width: 1280 })
    try {
      const main = page.getByRole("main")
      await main.getByText("Renew the subscription, then refresh.", { exact: true }).waitFor()
      await headingOf(page).getByText("Expired 2d ago", { exact: true }).waitFor()
      assert.equal(await main.getByText("Refresh failing").count(), 0, "no failing refresh's words")
      assert.equal(await main.getByRole("button", { name: "Retry" }).count(), 0, "nor its card's Retry")
      await main.getByRole("button", { name: "Refresh", exact: true }).waitFor()
      for (const [name, href] of [["Account", "https://panel.example/me"], ["Support", "https://support.example/help"]]) {
        assert.equal(await main.getByRole("link", { name: new RegExp(`^${name}`) }).last().getAttribute("href"), href, name)
      }
    } finally {
      await close()
    }
  })

  test("17. a source whose whole refresh history the daemon deleted still says when a refresh last worked", async () => {
    retained("steady", { failures: 1, failureCode: "timeout", checkedAt: hoursAgo(24 * 40), updatedAt: hoursAgo(24 * 50) }, [])
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const why = page.getByRole("dialog")
      await headingOf(page).getByText("Auto-refresh off", { exact: true }).waitFor()
      assert.equal(await refreshButton(page).getAttribute("aria-label"), "Refresh, auto-refresh off, last refresh failed", "paused on servers it can use, its failing refresh is no trouble")
      assert.equal(await toneOf(refreshButton(page)), "plain")
      assert.equal(await nav(page).locator('a[href$="/sources/steady"]').getByText("Refresh failing").count(), 0, "nor in the list")
      await refreshButton(page).click()
      await until(() => requests("GET", "api/sources/steady/refreshes").length > 0, "the history is read")
      await why.getByText("40d+ ago", { exact: true }).waitFor({ timeout: 3000 })
      assert.equal(await failureOf(why), "Timeout | Last worked 40d+ ago | Refresh Off")
    } finally {
      await close()
    }
  })

  test("17. Refresh is Pending from the click until the daemon has checked again, the spinner in its sign's place, its label staying, and where motion is reduced the label says Refreshing…; a screen reader hears Refreshing… either way", async () => {
    for (const reducedMotion of ["no-preference", "reduce"]) {
      seedTroubled()
      const { page, close } = await open("sources/steady", { width: 1280 })
      try {
        await page.emulateMedia({ reducedMotion })
        const refresh = refreshButton(page)
        assert.equal(await refresh.getAttribute("aria-label"), "Refresh, last worked 24 minutes ago")
        await refresh.click()
        await until(async () => (await refresh.getAttribute("aria-label")) === "Refreshing…", `${reducedMotion}: Refreshing… is heard`)
        assert.equal(await shownWords(refresh), reducedMotion === "reduce" ? "Refreshing…" : "24m ago", `${reducedMotion}: the label`)
        assert.equal(await refresh.locator("svg.lucide-refresh-cw").count(), 0, `${reducedMotion}: the spinner stands in the sign's place`)
        assert.equal(await refresh.locator("[data-slot=spinner]").evaluate((el) => getComputedStyle(el).animationName !== "none"), reducedMotion !== "reduce", `${reducedMotion}: the spinner turns where motion isn't reduced`)
        await until(() => requests("POST", "api/sources/steady/refresh").every((r) => r.status !== 0), `${reducedMotion}: the refresh answered`)
        await page.waitForTimeout(200)
        assert.equal(await refresh.getAttribute("aria-label"), "Refreshing…", `${reducedMotion}: still running once its write has landed`)
        assert.deepEqual([await refresh.isDisabled(), await refresh.evaluate((el) => getComputedStyle(el).opacity)], [true, "0.5"], `${reducedMotion}: at half strength and taking no press for as long as it runs`)
        const sent = requests("POST", "api/sources/steady/refresh").length
        await refresh.click({ force: true })
        await page.waitForTimeout(200)
        assert.equal(requests("POST", "api/sources/steady/refresh").length, sent, `${reducedMotion}: a press while it runs sends nothing`)
        const steady = daemon.source("steady")
        daemon.set({ sources: new Map(daemon.sources().map((x) => [x.id, x.id === "steady" ? { ...steady, origin: { ...steady.origin, fetch: { ...steady.origin.fetch, checkedAt: new Date().toISOString() } } } : x])) })
        daemon.refreshDocument("steady")
        await until(async () => (await shownWords(refresh).catch(() => "")) === "just now", `${reducedMotion}: the time it checked`)
        assert.equal(await refresh.getAttribute("aria-label"), "Refresh, last worked just now")
        /* A first refresh spins on its own, so where motion is reduced it says so in words too. */
        await page.goto(daemon.url + "sources/new")
        const first = headingOf(page).getByRole("button", { name: "Refreshing…" })
        await first.waitFor()
        assert.equal(await shownWords(first), reducedMotion === "reduce" ? "Refreshing…" : "", `${reducedMotion}: a first refresh's label`)
      } finally {
        await close()
      }
    }
  })

  test("17. a refresh the daemon refuses after another change moved the view takes a press again, with no spinner", async () => {
    seedTroubled()
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const refresh = refreshButton(page)
      await until(async () => (await refresh.getAttribute("aria-label")) === "Refresh, last worked 24 minutes ago", "Refresh at rest")
      let answer
      const answered = new Promise((done) => { answer = done })
      await page.route(`**${BASE}api/sources/steady/refresh`, async (route) => {
        await answered
        const { revision } = await fetch(daemon.url + "api/state").then((r) => r.json())
        await route.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": String(revision) }, body: JSON.stringify({ kind: "validation", reason: "badUserAgent", message: "A User-Agent is one line of at most 200 characters." }) })
      })
      await refresh.click()
      await until(async () => (await refresh.getAttribute("aria-label")) === "Refreshing…", "the press is out")
      const read = page.waitForResponse(async (r) => r.url().endsWith("api/state") && (await r.text()).includes('"name":"Elsewhere"'))
      daemon.renameSource("soon", "Elsewhere")
      await read
      await page.waitForTimeout(200)
      answer()
      await toast(page, "bad User-Agent").waitFor({ timeout: 3_000 })
      await until(async () => !(await refresh.isDisabled()), "Refresh takes a press again")
      assert.equal(await refresh.locator("[data-slot=spinner]").count(), 0, "and isn't turning for a refresh that was refused")
      assert.equal(await refresh.getAttribute("aria-label"), "Refresh, last worked 24 minutes ago")
    } finally {
      await close()
    }
  })

  test("17. each skipped entry shows once, on a dotted server count: its config heading's, and the rest, with their configs, beside Search, each with its reason and the provider's Support", async () => {
    seedTroubled()
    const { page, close } = await open("sources/steady", { width: 1280 })
    const said = async () => (await card(page).innerText().catch(() => "")).replace(/\s+/g, " ").trim()
    try {
      const frankfurt = page.locator("tbody th", { hasText: "Frankfurt" }).getByRole("button", { name: /^\d+ servers?\. 1 entry skipped\. wg: Unsupported protocol \(wireguard\)$/ })
      assert.match(await frankfurt.locator("[data-slot=dotted]").innerText(), /^\d+ servers?$/, "the config's server count, dotted")
      await frankfurt.click()
      await until(async () => (await said()) === "Skipped 1 wg Unsupported protocol (wireguard) Support", "the config's count: Skipped and its count, the entry and why, and Support")
      assert.equal(await card(page).getByRole("link", { name: /Support/ }).getAttribute("href"), "https://support.example/help")
      assert.equal(await card(page).locator("svg.lucide-list-x").count(), 0, "no list mark")
      await page.keyboard.press("Escape")
      assert.equal(await page.locator("tbody th", { hasText: "Amsterdam" }).locator("[data-slot=dotted]").count(), 0, "a config that skipped nothing counts its servers plainly")
      assert.match(await page.locator("tbody th", { hasText: "Amsterdam" }).innerText(), /Amsterdam\s+1 server$/)
      const loose = page.getByRole("button", { name: /^(\d+ of )?\d+ servers?\. 2 entries skipped\. Warsaw · proxy: Insecure TLS\. Entry 9: Malformed$/ })
      /* Click/tap only: hovering opens no duplicate peek popover; clicking opens the card with Support. */
      await page.mouse.move(0, 0)
      await loose.hover()
      await page.waitForTimeout(450)
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 0, "hovering skipped count opens no peek popover")
      await loose.click()
      await until(async () => (await said()) === "Skipped 2 Warsaw · proxy Insecure TLS Entry 9 Malformed Support", "clicking opens the skipped card with Support")
      assert.equal(await page.locator("[data-radix-popper-content-wrapper]").count(), 1, "only one popover opens")
      const rows = await rowsOf(card(page))
      assert.deepEqual(new Set(rows.map((r) => Math.round(r.value))).size, 1, "the count and the reasons share one edge")
      assert.deepEqual(new Set(rows.slice(1).map((r) => Math.round(r.nameLeft))).size, 1, "the entries line up with Skipped's name")
      assert.equal(await page.getByRole("button", { name: /entr(y|ies) skipped/ }).count(), 2)
      await page.keyboard.press("Escape")
      await page.mouse.move(0, 0)
      assert.equal(await toneOf(loose), "muted", "a quiet count, with no warning colour")
      await page.getByRole("searchbox", { name: "Search servers" }).or(page.getByRole("textbox", { name: "Search servers" })).fill("Frankfurt")
      await until(async () => /^\d+ of \d+ servers$/.test(await loose.locator("[data-slot=dotted]").innerText()), "searching, it says how many of them show")
      assert.equal(await page.locator("svg.lucide-circle-slash").count(), 0, "the ban sign is Block's alone")
    } finally {
      await close()
    }
  })

  test("17. pasted links' skipped entry offers Add, which opens Add servers at its field, focused, and so does their empty block", async () => {
    seedTroubled()
    const pasted = daemon.source("pasted")
    daemon.set({ sources: new Map(daemon.sources().map((x) => [x.id, x.id === "pasted" ? { ...pasted, diagnostics: [{ entry: 2, code: "malformed_entry", field: "" }] } : x])) })
    const { page, close } = await open("sources/pasted", { width: 1280 })
    try {
      const added = page.getByRole("dialog", { name: "Add servers" }).getByRole("textbox", { name: "Servers" })
      await page.getByRole("button", { name: "1 entry skipped. Entry 2: Malformed" }).click()
      assert.equal(await card(page).getByRole("button", { name: "Paste again" }).count(), 0, "the card never offers to replace every server")
      await card(page).getByRole("button", { name: "Add", exact: true }).click()
      await until(() => added.evaluate((el) => el === document.activeElement), "the card's Add focuses Add servers' field")
      await page.keyboard.press("Escape")
      await added.waitFor({ state: "detached" })
      await page.locator("main [data-slot=empty]").getByRole("button", { name: "Add", exact: true }).click()
      await until(() => added.evaluate((el) => el === document.activeElement), "the empty block's Add opens Add servers at its field")
    } finally {
      await close()
    }
  })

  test("17. a provider's announcement that fits its line is words, with no card", async () => {
    seedTroubled()
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const text = "Maintenance on Sunday night, 02:00 to 04:00 UTC. Servers in Frankfurt may drop for a few minutes."
      await headingOf(page).getByText(text).waitFor()
      assert.equal(await headingOf(page).getByRole("button", { name: text }).count(), 0, "a line shown whole opens nothing")
    } finally {
      await close()
    }
  })

  test("17. the announcement is one line under the heading, three on a phone, and a tap opens a cut one in full", async () => {
    seedTroubled()
    const text = "Maintenance on Sunday night, 02:00 to 04:00 UTC. Servers in Frankfurt may drop for a few minutes, and Amsterdam follows on Monday night at the same hours, while the provider moves both to a new data centre."
    const steady = daemon.source("steady")
    daemon.set({ sources: new Map(daemon.sources().map((x) => [x.id, x.id === "steady" ? { ...steady, origin: { ...steady.origin, provider: { ...steady.origin.provider, announcement: text } } } : x])) })
    const { page, close } = await open("sources/steady", { width: 360, touch: true })
    try {
      const line = headingOf(page).getByRole("button", { name: text })
      const shownLines = await line.locator("span").first().evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)))
      assert.ok(shownLines >= 1 && shownLines <= 3, `${shownLines} lines`)
      await line.tap()
      await until(async () => (await card(page).innerText().catch(() => "")) === text, "the announcement in full")
    } finally {
      await close()
    }
  })

  test("17. a card fits the screen's width and wraps, breaking a word too long for it", async () => {
    seedTroubled()
    const text = `Maintenance${"x".repeat(160)}`
    const steady = daemon.source("steady")
    daemon.set({ sources: new Map(daemon.sources().map((x) => [x.id, x.id === "steady" ? { ...steady, origin: { ...steady.origin, provider: { ...steady.origin.provider, announcement: text } } } : x])) })
    const { page, close } = await open("sources/steady", { width: 360, touch: true })
    try {
      await headingOf(page).getByRole("button", { name: text }).tap()
      await until(async () => (await card(page).innerText().catch(() => "")) === text, "the announcement's card")
      const fit = await card(page).evaluate((el) => {
        const box = el.firstElementChild
        const words = document.createRange()
        words.selectNodeContents(box)
        return { right: Math.max(box.getBoundingClientRect().right, words.getBoundingClientRect().right), width: innerWidth, overflow: box.scrollWidth - box.clientWidth }
      })
      assert.ok(fit.right <= fit.width && fit.overflow <= 0, `the card's words stay on the screen: ${JSON.stringify(fit)}`)
    } finally {
      await close()
    }
  })

  test("an unread announcement shows a sidebar mark and notice bar; Mark read hides both across reload into a borderless metadata Fact; new text re-shows unread", async () => {
    seedTroubled()
    const firstText = "Maintenance on Sunday night, 02:00 to 04:00 UTC. Servers in Frankfurt may drop for a few minutes."
    const { page, close } = await open("sources/steady", { width: 1280 })
    try {
      const steadyRow = nav(page).locator("a[href$='/sources/steady']")
      await steadyRow.locator("[data-slot=announcement-mark]").waitFor()
      assert.deepEqual([await steadyRow.locator("[data-slot=announcement-mark] svg.lucide-megaphone").count(), await steadyRow.locator("[data-slot=announcement-mark] .rounded-full").count()], [1, 0], "a bare megaphone, no dot")
      const bar = headingOf(page).locator("[data-slot=announcement]")
      await bar.getByText(firstText).waitFor()
      assert.equal(await headingOf(page).locator("[data-slot=announcement-trigger]").count(), 0, "no inline fact trigger while unread")

      const markRead = bar.getByRole("button", { name: "Mark read" })
      await markRead.focus()
      await page.keyboard.press("Enter")
      await until(async () => (await bar.count()) === 0, "notice bar hides after Mark read")
      await until(async () => (await steadyRow.locator("[data-slot=announcement-mark]").count()) === 0, "sidebar mark clears after Mark read")
      const trigger = headingOf(page).locator("[data-slot=source-facts] [data-slot=announcement-trigger]")
      await trigger.waitFor()
      assert.equal(await trigger.evaluate((el) => getComputedStyle(el).borderTopWidth), "0px", "read trigger is borderless inside source-facts")
      await until(async () => (await page.evaluate(() => document.activeElement?.getAttribute("data-slot"))) === "announcement-trigger", "Mark read hands keyboard focus to read megaphone fact")

      // Persists across reload.
      await page.reload()
      await trigger.waitFor()
      assert.equal(await headingOf(page).locator("[data-slot=announcement]").count(), 0, "still hidden after reload")
      assert.equal(await steadyRow.locator("[data-slot=announcement-mark]").count(), 0, "sidebar mark stays clear after reload")

      // Hover/click opens plain Fact card with message text only (no "Provider message" footer, no "Mark unread" button).
      await trigger.hover()
      const pop = card(page)
      await pop.getByText(firstText).waitFor()
      assert.equal((await pop.innerText()).trim(), firstText, "plain card holds only the message text")
      assert.equal(await pop.getByRole("button", { name: "Mark unread" }).count(), 0, "no Mark unread button")

      // Provider updates text -> automatically flips back to unread.
      const nextText = "Scheduled upgrade on Tuesday at 01:00 UTC."
      const steady = daemon.source("steady")
      daemon.set({ sources: new Map(daemon.sources().map((x) => [x.id, x.id === "steady" ? { ...steady, origin: { ...steady.origin, provider: { ...steady.origin.provider, announcement: nextText } } } : x])) })
      await page.reload()
      await bar.getByText(nextText).waitFor()
      await steadyRow.locator("[data-slot=announcement-mark]").waitFor()
    } finally {
      await close()
    }
  })
})

describe("a source's Used by", () => {
  const usage = (page) => page.locator("main [data-slot=used-by]")

  test("17. a source no route takes as its Exit has none; one a client is on has Used by under the heading, read-only, with no switch of its servers", async () => {
    const { page, close } = await open("sources/aurora")
    try {
      await page.locator("[data-slot=source-heading]").waitFor()
      await page.locator("tbody tr").first().waitFor()
      assert.equal(await usage(page).count(), 0, "EU is on a group of the source, not on the source")
      daemon.changeSlot("eu", { exit: { kind: "source", source: "aurora" } })
      await usage(page).waitFor()
      assert.equal(await shownWords(usage(page)), "Used by EU")
      const [heading, under] = await Promise.all([page.locator("[data-slot=source-heading] > div").first().boundingBox(), usage(page).boundingBox()])
      assert.ok(under.y >= heading.y + heading.height - 0.5, "under the heading's line")
      assert.equal(await usage(page).locator("button, [role=combobox]").count(), 0, "read-only")
    } finally {
      await close()
    }
  })

  test("17. deleting an unreferenced source sends no refreshes read after DELETE and triggers no 404", async () => {
    const spare = { ...daemon.source("aurora"), id: "spare", name: "Spare", usedBy: [] }
    daemon.set({ sources: new Map([["aurora", daemon.source("aurora")], ["spare", spare]]) })
    const { page, close } = await open("sources/spare")
    try {
      await page.locator("[data-slot=source-heading]").waitFor()
      const seen = []
      page.on("response", (res) => {
        if (res.url().includes("/api/sources/spare")) seen.push({ method: res.request().method(), url: res.url(), status: res.status() })
      })
      await page.getByRole("button", { name: "Delete Spare" }).click()
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click()
      await page.waitForURL(/\/servers$/)
      await page.waitForTimeout(300)
      const delIdx = seen.findIndex((r) => r.method === "DELETE")
      assert.ok(delIdx >= 0, "DELETE recorded")
      const after = seen.slice(delIdx + 1).filter((r) => r.url.includes("/refreshes"))
      assert.deepEqual(after, [], "no GET refreshes after DELETE")
      assert.deepEqual(seen.filter((r) => r.status === 404), [], "no 404 on deleted source")
    } finally {
      await close()
    }
  })
})
