// The page end to end against the fake daemon: a group's page, its rule, its filters and its saves.
import assert from "node:assert/strict"
import { gatewayRow, groupView, server, slotView, source } from "./fake-daemon.mjs"
import {
  describe, test, addMenu, among, BASE, boxOf, daemon, deleteRefusedOverAnOldRead, dimmed, discardOf, draftGroup, holdWrites, linesOf, nav,
  open, openFilter, openHolding, OUTSIDE, readsAnswered, requests, rowOf, rule, saveBar, saveButton, seedGroups, showOthers,
  staleDeleteAsksAgain, STORED_GROUP, tableNow, tableOf, textChip, toast, until,
} from "./page-harness.mjs"

const tablesSeen = async (page) => (await page.evaluate(() => window.tablesSeen)).map((t) => JSON.parse(t))

/** Starts writing down the table each time the page changes. `tablesSeen` returns each distinct table in turn. */
async function recordTables(page) {
  await page.evaluate(`void (window.tableNow = ${tableNow})`)
  await page.evaluate(() => {
    const seen = [window.tableNow()]
    window.tablesSeen = seen
    new MutationObserver(() => { const t = window.tableNow(); if (t !== seen.at(-1)) seen.push(t) })
      .observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true })
  })
}

describe("a group's page", () => {
  const row = rowOf
  /** A new group's Create, where a stored group's rule has Save. */
  const createButton = (page) => saveBar(page).getByRole("button", { name: "Create", exact: true })

  test("17. the list names each group with its members, and a group's table says which slots use what", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora")
    try {
      await row(page, "Amsterdam").waitFor()
      const link = (id) => nav(page).locator(`a[href$="/groups/${id}"]`)
      assert.match(await link("all-aurora").innerText(), /All Aurora\s+3/)
      assert.match(await link("mine").innerText(), /Mine\s+2/)
      await link("germany").waitFor()
      const amsMore = row(page, "Amsterdam").locator("td[data-col=usedBy] [data-slot=used-by-more]")
      await amsMore.waitFor()
      assert.equal((await amsMore.innerText()).trim(), "1")
      assert.match(await amsMore.getAttribute("aria-label"), /\bEU\b/)
      assert.equal(await row(page, "Frankfurt").locator("td[data-col=usedBy] [data-slot=used-by-more]").count(), 0, "only the server the slot is on")
    } finally {
      await close()
    }
  })

  test("17. Used by opens a compact popover linking the slot and the group it reaches a server through consistently across every tab, and never names a source, a press on a link opening no details", async () => {
    seedGroups()
    /** Amsterdam's Used by popover on `path`: each link's name and where it goes. */
    const inUse = async (path, exit) => {
      if (exit) daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit })]]) })
      const { page, close } = await open(path)
      try {
        const more = row(page, "Amsterdam").locator("td[data-col=usedBy] [data-slot=used-by-more]")
        await more.waitFor()
        assert.equal((await more.innerText()).trim(), "1", "compact count button for one active exit")
        await more.click()
        const popover = page.getByRole("dialog", { name: "Used by 1 exit" })
        await popover.waitFor()
        return await popover.locator("a").evaluateAll((as) => as.map((a) => [a.title, new URL(a.href).pathname.replace(/^\/proxy\/?/, "/")]))
      } finally {
        await close()
      }
    }
    const pool = [["All Aurora", "/groups/all-aurora"], ["EU", "/"]]
    assert.deepEqual(await inUse("servers"), pool, "All servers")
    assert.deepEqual(await inUse("groups/mine"), pool, "another group's tab")
    assert.deepEqual(await inUse("sources/aurora"), pool, "the source the group reaches it through")
    assert.deepEqual(await inUse("groups/all-aurora"), pool, "the group's own tab shows the same Used by")
    assert.deepEqual(await inUse("sources/aurora", { kind: "source", source: "aurora" }), [["EU", "/"]], "the source's own tab")
    assert.deepEqual(await inUse("groups/all-aurora", { kind: "source", source: "aurora" }), [["EU", "/"]], "a slot on a source names the client alone, never the source")
    assert.deepEqual(await inUse("servers", { kind: "server", server: "l-ams" }), [["EU", "/"]], "a slot straight on the server")
    daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: "EU", exit: { kind: "group", group: "all-aurora" } })]]) })
    const { page, close } = await open("servers")
    try {
      await row(page, "Amsterdam").locator("td[data-col=usedBy] [data-slot=used-by-more]").click()
      await page.getByRole("dialog", { name: "Used by 1 exit" }).getByRole("link", { name: /All Aurora/ }).click()
      await page.waitForURL(/\/groups\/all-aurora$/)
      assert.equal(await page.getByRole("dialog", { name: "Amsterdam" }).count(), 0, "the link moved the page, opening no details")
    } finally {
      await close()
    }
  })

  test("17. at 1280 and 640 px, a long slot name stays whole inside Used by's popover, on a single server and on a pool, each a link by its whole name", async () => {
    seedGroups()
    const long = "West Wing Conference Room Television"
    for (const width of [1280, 640]) {
      daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: long, exit: { kind: "server", server: "l-ams" } })]]) })
      let { page, close } = await open("servers", { width })
      try {
        const more = row(page, "Amsterdam").locator("td[data-col=usedBy] [data-slot=used-by-more]")
        await more.waitFor()
        await more.click()
        const popover = page.getByRole("dialog", { name: "Used by 1 exit" })
        const text = popover.getByText(long, { exact: true })
        await text.waitFor()
        assert.equal(await text.evaluate((el) => el.scrollWidth <= el.clientWidth + 0.5), true, `at ${width} px the name is never cut`)
      } finally {
        await close()
      }
      daemon.set({ slots: new Map([["eu", slotView("eu", 3, { name: long, exit: { kind: "group", group: "all-aurora" } })]]) });
      ({ page, close } = await open("servers", { width }))
      try {
        const more = row(page, "Amsterdam").locator("td[data-col=usedBy] [data-slot=used-by-more]")
        await more.click()
        const popover = page.getByRole("dialog", { name: "Used by 1 exit" })
        const carries = popover.locator("a")
        await carries.first().waitFor()
        assert.deepEqual(await carries.evaluateAll((as) => as.map((a) => a.title)), ["All Aurora", long], `at ${width} px it links the pool and the slot by its whole name`)
      } finally {
        await close()
      }
    }
  })

  test("17. a group's Source filter offers every source, one with no server included", async () => {
    daemon.set({ sources: new Map([["aurora", source(1)], ["empty", { ...source(1), id: "empty", name: "Empty", firstChoice: null, order: [], stored: 0 }]]) })
    const { page, close } = await open("groups/all-aurora", { width: 390 })
    try {
      await row(page, "Amsterdam").waitFor()
      const dialog = await openFilter(page, "Source")
      const options = (await dialog.getByRole("option").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim())
      assert.deepEqual(options, ["Aurora 3", "Empty 0"])
      await dialog.getByRole("option", { name: /Empty/ }).click()
      await page.keyboard.press("Escape")
      await page.getByRole("group", { name: "Source filter" }).getByText("Empty").waitFor()
    } finally {
      await close()
    }
  })

  test("17. with no groups, Add still offers a group, and makes one", async () => {
    daemon.set({ groups: new Map(), slots: new Map() })
    const { page, close } = await open("servers")
    try {
      await nav(page).getByRole("link", { name: /Aurora/ }).waitFor()
      assert.equal(await nav(page).getByText("Groups", { exact: true }).count(), 0)
      await draftGroup(page)
      await boxOf(page, "Paris").click()
      await createButton(page).click()
      await page.waitForURL(STORED_GROUP)
      await nav(page).getByText("Groups", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. until the daemon answers what a group's rule matches, its saved members stand in, and ticks can still be edited locally", async () => {
    daemon.set({ groups: new Map([["one", groupView("one", 1, { name: "Paris", members: rule(["aurora"], [], "ticked"), ticked: ["l-par"] })]]) })
    const { page, close } = await open("")
    try {
      let release
      const held = new Promise((r) => { release = r })
      await page.route("**/api/groups/preview", async (route) => { await held; await route.continue() })
      await page.goto(daemon.url + "groups/one")
      await rowOf(page, "Paris").waitFor()
      await showOthers(page)
      assert.deepEqual([await dimmed(page, "Paris"), await dimmed(page, "Frankfurt")], [false, true], "the saved members before the answer")
      await boxOf(page, "Frankfurt").click()
      await saveBar(page).waitFor()
      assert.deepEqual(daemon.group("one").ticked, ["l-par"])
      release()
      await until(async () => !(await dimmed(page, "Frankfurt")) && (await dimmed(page, "Amsterdam")), "the answer lights the ticked server the rule matches")
      await discardOf(page).click()
      daemon.set({ groups: new Map([["de", groupView("de", 1, { name: "Germany", members: rule(["aurora"], ["DE"]) })]]) })
      let again
      const heldAgain = new Promise((r) => { again = r })
      await page.unroute("**/api/groups/preview")
      await page.route("**/api/groups/preview", async (route) => { await heldAgain; await route.continue() })
      await page.goto(daemon.url + "groups/de")
      await showOthers(page)
      await rowOf(page, "Paris").waitFor()
      assert.deepEqual([await dimmed(page, "Frankfurt"), await dimmed(page, "Paris")], [false, true], "with no box condition too, only the saved members before the answer")
      again()
    } finally {
      await close()
    }
  })

  test("17. the box column's filter is one choice of Selected and Not selected with their counts and no search, sets the rule's box condition with one chosen and none when the chosen one is pressed again, and its chip says the value in words", async () => {
    daemon.set({ groups: new Map([["mixed", groupView("mixed", 1, { name: "Mixed", members: rule(["aurora"]), ticked: ["l-par"] })]]) })
    const { page, close } = await open("groups/mixed")
    try {
      await rowOf(page, "Paris").waitFor()
      /** Each option as the set filters draw one: its words, its count, the stock checkboxes in it and how many are ticked, and any other box or check drawn. */
      const optionsOf = (dialog) => dialog.getByRole("option").evaluateAll((os) => os.map((o) => [
        o.querySelector("[data-facet]").textContent, o.querySelector(":scope > .tabular-nums").textContent,
        o.querySelectorAll("[data-slot=checkbox]").length, o.querySelectorAll("[data-slot=checkbox][data-state=checked]").length,
        [...o.querySelectorAll(".size-4.border:not([data-slot=checkbox]), :scope > svg.lucide-check")].filter((e) => e.checkVisibility()).length,
      ]))
      const country = await openFilter(page, "Country")
      await country.getByRole("option", { name: /Germany/ }).click()
      assert.deepEqual((await optionsOf(country)).find((o) => o[0] === "Germany").slice(2), [1, 1, 0], "Country picks with one stock checkbox per row")
      await country.getByRole("option", { name: /Germany/ }).click()
      await page.keyboard.press("Escape")
      await country.waitFor({ state: "detached" })
      const dialog = await openFilter(page, "Selection")
      const choices = (d) => d.getByRole("radiogroup", { name: "Selection", exact: true })
      const chosen = (d) => choices(d).locator('[role=radio][aria-checked="true"]').allInnerTexts()
      assert.deepEqual(await choices(dialog).getByRole("radio").allInnerTexts(), ["Selected (1)", "Not selected (2)"], "one choice of the two, each with its count")
      assert.deepEqual(await chosen(dialog), [], "neither chosen")
      assert.equal(await dialog.locator("input").count(), 0, "no search for two values")
      assert.equal(await dialog.getByRole("radio", { name: "is none of" }).count(), 0, "two values need no is none of")
      await choices(dialog).getByRole("radio", { name: "Not selected (2)" }).click()
      await until(async () => JSON.stringify(await chosen(dialog)) === '["Not selected (2)"]', "the one chosen is pressed")
      await page.keyboard.press("Escape")
      await until(async () => JSON.stringify((await tableOf(page)).rows) === JSON.stringify(["+:Frankfurt", "+:Amsterdam", "-:Paris"]), "Not selected dims the ticked row and hides none")
      await saveBar(page).waitFor()
      assert.equal((await tableOf(page)).chips[0], "☐ Not selected", "its chip first, in the columns' order, with its box mark and words")
      assert.equal(await page.getByRole("button", { name: "Edit Selection filter, Not selected", exact: true }).count(), 1, "the chip's name says its value in words")
      const again = await openFilter(page, "Selection")
      await choices(again).getByRole("radio", { name: "Selected (1)" }).click()
      await until(async () => JSON.stringify(await chosen(again)) === '["Selected (1)"]', "the other choice takes its place")
      await until(async () => (await tableOf(page)).chips[0] === "☑ Selected", "Selected is the condition")
      await choices(again).getByRole("radio", { name: "Selected (1)" }).click()
      await until(async () => (await tableOf(page)).rows.every((r) => r.startsWith("+")), "pressing the chosen one again is no box condition")
      assert.deepEqual((await tableOf(page)).chips.filter((c) => /^(☑|☐) /.test(c)), [], "and no Selection chip")
      await choices(again).getByRole("radio", { name: "Selected (1)" }).click()
      await page.keyboard.press("Escape")
      await until(async () => (await tableOf(page)).chips[0] === "☑ Selected", "chosen again, it is the condition")
      await page.getByRole("button", { name: "Remove Selection filter" }).click()
      await until(async () => (await tableOf(page)).rows.every((r) => r.startsWith("+")), "every row lit again")
      await saveBar(page).waitFor({ state: "hidden" })
    } finally {
      await close()
    }
  })

  test("17. the filters' popover fits its tabs with every filter set, each dot inside its tab, so a dot adds no width, at 1280 and 390 px", async () => {
    const among = (values) => ({ not: false, values })
    daemon.set({ groups: new Map([
      ["all-set", groupView("all-set", 1, { name: "All set", members: { sources: among(["aurora"]), countries: among(["DE"]), protocols: among(["vless"]), include: "a", exclude: "", box: "ticked" }, ticked: ["l-fra"] })],
      ["none-set", groupView("none-set", 1, { name: "None set", members: { sources: among([]), countries: among([]), protocols: among([]), include: "", exclude: "", box: null } })],
    ]) })
    const { page, close } = await open("groups/all-set")
    /* The popover's opening zoom ends first, so every tab is measured at one scale. */
    const opened = (tabs) => tabs.evaluate((el) => Promise.allSettled(el.closest("[data-slot=popover-content]").getAnimations({ subtree: true }).map((a) => a.finished)))
    const widths = async (group) => {
      await page.goto(daemon.url + `groups/${group}`)
      await rowOf(page, "Frankfurt").waitFor()
      await page.getByRole("button", { name: "Filter", exact: true }).click()
      const tabs = page.getByRole("dialog").locator('[aria-label="Filter"]')
      await opened(tabs)
      const shown = await tabs.evaluate((el) => [...el.children].map((c) => c.getBoundingClientRect().width))
      await page.keyboard.press("Escape")
      await page.getByRole("dialog").waitFor({ state: "detached" })
      return shown
    }
    try {
      const [dotted, plain] = [await widths("all-set"), await widths("none-set")]
      assert.ok(dotted.every((w, i) => Math.abs(w - plain[i]) <= 1), `each tab is as wide with its dot as without: ${dotted} and ${plain}`)
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 })
        await page.goto(daemon.url + "groups/all-set")
        await rowOf(page, "Frankfurt").waitFor()
        await page.getByRole("button", { name: "Filter", exact: true }).click()
        const tabs = page.getByRole("dialog").locator('[aria-label="Filter"]')
        await opened(tabs)
        const fit = await tabs.evaluate((el) => {
          const box = el.closest("[data-slot=popover-content]").getBoundingClientRect()
          const style = getComputedStyle(el.closest("[data-slot=popover-content]"))
          const items = [...el.children].map((c) => c.getBoundingClientRect())
          return { dots: el.querySelectorAll("[aria-hidden].rounded-full").length, overflow: el.scrollWidth - el.clientWidth, right: Math.round(box.right - parseFloat(style.paddingRight) - items.at(-1).right) }
        })
        assert.equal(fit.dots, 5, `${width} px: every tab carries its dot`)
        assert.ok(fit.overflow <= 0 && fit.right >= 0, `${width} px: the tabs fit inside the popover: ${JSON.stringify(fit)}`)
        await page.keyboard.press("Escape")
        await page.getByRole("dialog").waitFor({ state: "detached" })
      }
    } finally {
      await close()
    }
  })

  test("17. at 360 px a group's box is the stock 16px box, its press 28px, 12px in from the table's edge and clear of the dot and the name, and nothing scrolls sideways", async () => {
    const { page, close } = await open("groups/all-aurora", { width: 360 })
    try {
      await row(page, "Amsterdam").waitFor()
      const edge = await page.locator("table").evaluate((t) => t.getBoundingClientRect().left)
      for (const name of ["Frankfurt", "Amsterdam", "Paris"]) {
        const [box, dot, label] = await row(page, name).evaluate((tr) => [
          "[role=checkbox]", "td[data-col=status] [role=img]", "[data-slot=server-name]",
        ].map((q) => tr.querySelector(q)?.getBoundingClientRect().toJSON() ?? null))
        assert.deepEqual([box.width, box.height], [16, 16], `${name}: the box`)
        assert.ok(box.left - edge >= 12, `${name}: the box ${box.left - edge}px in from the table's edge`)
        assert.ok(box.right <= dot.left, `${name}: the box ends at ${box.right}, the dot starts at ${dot.left}`)
        assert.ok(box.right <= label.left, `${name}: clear of the name`)
      }
      const press = await row(page, "Paris").getByRole("checkbox").evaluate((el) => {
        const r = el.getBoundingClientRect()
        return [r.left - 5, r.right + 5, r.top - 5, r.bottom + 5].map((at, i) => document.elementFromPoint(i < 2 ? at : r.left + 8, i < 2 ? r.top + 8 : at)?.closest("[role=checkbox]") === el)
      })
      assert.deepEqual(press, [true, true, true, true], "the box takes a press 6px past each of its edges")
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360, "the page scrolls no sideways")
      assert.ok(await page.locator("table").evaluate((t) => t.scrollWidth <= t.parentElement.clientWidth), "nor the table")
    } finally {
      await close()
    }
  })

  test("17. one chip shows whole after Filter on All servers and a group's tab at 360, 768 and 1280 px, with nothing scrolled, what ends the line in reach and Name as wide", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    const chips = () => page.locator("[data-slot=filter-controls]")
    const nameWidth = async () => (await page.locator("thead th").filter({ hasText: "Name" }).boundingBox()).width
    const tabs = [
      { tab: "All servers", ends: [page.getByRole("button", { name: "Save as group", exact: true })] },
      /* A draft's Create and count stand from the start, as there is always something to create. */
      { tab: "a new group's draft", ends: [createButton(page), page.getByText(/^\d+ servers?$/)], open: async () => { await addMenu(page, "Group"); await page.getByLabel("Name of New group").waitFor() }, stays: true },
    ]
    try {
      await rowOf(page, "Amsterdam").waitFor()
      for (const { tab, ends, open, stays } of tabs) {
        await page.setViewportSize({ width: 1440, height: 900 })
        await open?.()
        const columns = { 360: [["Country", /Germany/], ["Source", /Acme/], ["Protocol", /VLESS/]], 768: [["Source", /Acme/]], 1280: [["Country", /Germany/]] }
        for (const width of [360, 768, 1280]) {
          await page.setViewportSize({ width, height: 900 })
          await rowOf(page, "Amsterdam").waitFor()
          const name = await nameWidth()
          const filterAt = await page.getByRole("button", { name: "Filter", exact: true }).boundingBox()
          for (const [column, option] of columns[width]) {
            const at = `${column} on ${tab} at ${width} px`
            await openFilter(page, column)
            await page.getByRole("dialog").getByRole("option", { name: option }).click()
            await page.keyboard.press("Escape")
            await page.getByRole("dialog").waitFor({ state: "detached" })
            await ends[0].waitFor()
            const [chip, line, filter] = [await page.getByRole("group", { name: `${column} filter` }).boundingBox(), await chips().boundingBox(), await page.getByRole("button", { name: "Filter", exact: true }).boundingBox()]
            assert.equal(await chips().evaluate((el) => el.scrollLeft), 0, `nothing scrolled: ${at}`)
            assert.ok(chip.x >= line.x - 0.5 && chip.x + chip.width <= line.x + line.width + 0.5, `the chip shows whole: ${at}, ${chip.x}-${chip.x + chip.width} in ${line.x}-${line.x + line.width}`)
            if (width === 360) assert.ok(filter.x + filter.width <= width && chip.y >= filter.y + filter.height, `the chip under Search and Filter: ${at}`)
            else assert.ok(filter.x >= 0 && filter.x + filter.width <= chip.x && Math.abs(filter.y - chip.y) < 1, `Filter starts the chip's row: ${at}`)
            assert.deepEqual(filter, filterAt, `Filter where it stood with no chip: ${at}`)
            for (const end of ends) {
              const box = await end.boundingBox()
              assert.ok(box.x >= 0 && box.x + box.width <= width, `${await end.innerText()} in reach: ${at}`)
            }
            assert.equal(await nameWidth(), name, `Name as wide as with no chip: ${at}`)
            await page.getByRole("button", { name: `Remove ${column} filter` }).click()
            if (stays) await page.getByRole("group", { name: `${column} filter` }).waitFor({ state: "detached" })
            else await ends[0].waitFor({ state: "detached" })
          }
        }
      }
    } finally {
      await close()
    }
  })

  test("17. with search open on a new group's unsaved Source at 320, 360 and 390 px, its count, Create and Cancel keep apart and a tap at Create's or Cancel's centre reaches it", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    try {
      await addMenu(page, "Group")
      await page.getByLabel("Name of New group").waitFor()
      await openFilter(page, "Source")
      await page.getByRole("dialog").getByRole("option", { name: /Acme/ }).click()
      await page.keyboard.press("Escape")
      await page.getByRole("dialog").waitFor({ state: "detached" })
      await page.getByPlaceholder("Search").fill("proxy")
      const count = page.getByText(/^\d+ servers?$/)
      for (const width of [320, 360, 390]) {
        await page.setViewportSize({ width, height: 900 })
        await createButton(page).waitFor()
        const boxes = await page.evaluate(() => {
          const bar = document.querySelector('[aria-label="Unsaved changes"]')
          const at = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom } }
          const [cancel, create] = [...bar.querySelectorAll("button")]
          const count = [...document.querySelectorAll("*")].find((el) => /^\d+ servers?$/.test(el.textContent) && el.children.length === 0)
          const hit = (el) => { const r = el.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return top?.closest("button") === el }
          return { cancel: at(cancel), create: at(create), count: at(count), hits: { Cancel: hit(cancel), Create: hit(create) } }
        })
        const apart = (a, b) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top
        for (const name of ["Cancel", "Create"]) {
          assert.ok(boxes.hits[name], `${width} px: ${name}'s centre reaches ${name}: ${JSON.stringify(boxes)}`)
          assert.ok(apart(boxes[name.toLowerCase()], boxes.count), `${width} px: the count keeps off ${name}: ${JSON.stringify(boxes)}`)
        }
        assert.ok(boxes.count.left >= 0 && boxes.count.right <= width, `${width} px: the count shows whole: ${JSON.stringify(boxes.count)}`)
        assert.ok(await count.isVisible(), `${width} px: the count shows`)
      }
    } finally {
      await close()
    }
  })

  /** The names of the rows a table shows, or on a group's tab those it holds. */
  const namesShown = (page, held = false) => page.locator("tbody tr").evaluateAll((trs, [held, outside]) => trs
    .filter((tr) => !held || !tr.cells[tr.cells.length - 1].className.includes(outside)).map((tr) => tr.querySelector("td button[type=button]:not([role=checkbox])").textContent).toSorted(), [held, OUTSIDE])
  const saveAs = (page) => page.getByRole("button", { name: "Save as group", exact: true })

  test("17. on All servers, filters that match no server leave Save as group in place, taking no press and saying why", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    try {
      await row(page, "Amsterdam").waitFor()
      await openFilter(page, "Country")
      await page.getByRole("dialog").getByRole("option", { name: /Japan/ }).click()
      await page.keyboard.press("Escape")
      await until(async () => (await page.locator("tbody tr").count()) === 0, "no server in Japan")
      assert.equal(await saveAs(page).isDisabled(), true, "Save as group takes no press")
      await page.getByText("No servers match", { exact: true }).waitFor()
      await openFilter(page, "Country")
      await page.getByRole("dialog").getByRole("option", { name: /Germany/ }).click()
      await page.keyboard.press("Escape")
      await until(async () => (await page.locator("tbody tr").count()) === 3, "Germany's servers")
      assert.equal(await saveAs(page).isDisabled(), false, "a match makes it pressable again")
      assert.equal(await saveAs(page).getAttribute("title"), null)
    } finally {
      await close()
    }
  })

  test("17. Save as group pressed spins over its kept word, as wide, at half strength, and keeps the keys until its group opens", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    try {
      await row(page, "Amsterdam").waitFor()
      await openFilter(page, "Country")
      await page.getByRole("dialog").getByRole("option", { name: /Germany/ }).click()
      await page.keyboard.press("Escape")
      await until(async () => (await page.locator("tbody tr").count()) === 3 && (await saveAs(page).isEnabled()), "Germany's servers and Save as group")
      /* The filters give the keys back once they have faded, which would take them from a press just before. */
      await until(() => page.getByRole("button", { name: "Filter servers by Country", exact: true }).evaluate((el) => el === document.activeElement), "the keys back on Country's header")
      let release
      const released = new Promise((r) => { release = r })
      await page.route("**/api/groups/*", async (r) => { if (r.request().method() === "PUT") await released; await r.continue().catch(() => {}) })
      const shape = () => saveAs(page).evaluate((el) => ({ width: el.getBoundingClientRect().width, text: el.textContent, svgs: el.querySelectorAll("svg").length, busy: el.getAttribute("aria-busy"), held: el.getAttribute("aria-disabled"), focused: el === document.activeElement, opacity: getComputedStyle(el).opacity }))
      const idle = await shape()
      await saveAs(page).click()
      await until(async () => (await shape()).opacity === "0.5", "the create out, its button faded")
      assert.deepEqual(await shape(), { width: idle.width, text: "Save as group", svgs: 1, busy: "true", held: "true", focused: true, opacity: "0.5" })
      await saveAs(page).click({ force: true })
      release()
      await page.getByLabel("Name of New group").waitFor()
      assert.equal(daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(BASE + "api/groups/")).length, 1, "the press while out sent nothing")
    } finally {
      await close()
    }
  })

  test("17. on All servers, Country is Germany then Save as group opens a new group to name, whose members are the rows that were shown", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    try {
      await row(page, "Amsterdam").waitFor()
      assert.equal(await saveAs(page).count(), 0, "nothing to save before a filter is set")
      await openFilter(page, "Country")
      await page.getByRole("dialog").getByRole("option", { name: /Germany/ }).click()
      await page.keyboard.press("Escape")
      await until(async () => (await page.locator("tbody tr").count()) === 3, "Germany's servers alone")
      const shown = await namesShown(page)
      const [last, end] = [await page.getByRole("group", { name: "Country filter" }).boundingBox(), await saveAs(page).boundingBox()]
      assert.ok(end.x >= last.x + last.width, "Save as group ends the chip line")
      assert.equal(await page.getByText("Status isn’t saved", { exact: true }).count(), 0, "no Status note without a Status filter")
      await saveAs(page).click()
      const name = page.getByLabel("Name of New group")
      await name.waitFor()
      assert.ok(await name.evaluate((el) => el === document.activeElement), "its name is ready to type")
      const id = new URL(page.url()).pathname.split("/").pop()
      const { members } = daemon.group(id)
      assert.deepEqual(members, { sources: { not: false, values: [] }, countries: { not: false, values: ["DE"] }, protocols: { not: false, values: [] }, include: "", exclude: "", box: null })
      await until(async () => JSON.stringify(await namesShown(page, true)) === JSON.stringify(shown), `the group holding ${shown}`)
    } finally {
      await close()
    }
  })

  test("17. Save as group carries Name, Source and Protocol and not Status, its rule matches a name as the filter did, without case, and a pattern Go refuses rings its chip, says why in its editor and makes no group", async () => {
    daemon.addAcme()
    const groupCount = async () => (await (await fetch(daemon.url + "api/state")).json()).groups.length
    const groups = await groupCount()
    const { page, close } = await open("servers")
    const choose = async (column, option) => {
      await openFilter(page, column)
      /* Status's three values are boxes with no search; every other set's are a searched list's options. */
      await page.getByRole("dialog").getByRole(column === "Status" ? "checkbox" : "option", { name: option }).click()
      await page.keyboard.press("Escape")
      await page.getByRole("dialog").waitFor({ state: "detached" })
    }
    const named = async (pattern) => {
      await openFilter(page, "Name")
      await textChip(page, "Name matches").fill(pattern)
      await page.keyboard.press("Escape")
      await page.getByRole("dialog").waitFor({ state: "detached" })
    }
    try {
      await row(page, "Amsterdam").waitFor()
      await choose("Status", /Online/)
      assert.equal(await saveAs(page).count(), 0, "no rule holds a status")
      await choose("Source", /Acme/)
      await choose("Protocol", /VLESS/)
      await named("(?=edge)")
      const chip = page.getByRole("button", { name: "Edit Name matches filter" })
      await until(async () => (await chip.getAttribute("aria-invalid")) === "true", "the refused chip ringed")
      assert.equal(await page.getByText("Lookahead not supported", { exact: true }).count(), 0, "no words on the line")
      assert.equal(await saveAs(page).count(), 0, "a refused pattern offers no Save as group")
      await chip.click()
      const editor = page.getByRole("dialog")
      assert.equal(await editor.locator("[data-slot=field-error]").innerText(), "Lookahead not supported", "the editor says why the pattern is refused")
      assert.equal(await textChip(page, "Name matches").getAttribute("aria-invalid"), "true")
      await page.keyboard.press("Escape")
      await editor.waitFor({ state: "detached" })
      assert.equal(await groupCount(), groups, "no group made")
      await page.getByRole("button", { name: "Remove Name matches filter" }).click()
      await named("edge")
      await until(async () => (await page.locator("tbody tr").count()) === 6, "the same six rows, though the pattern is lower case")
      const shown = await namesShown(page)
      const statusNote = page.getByText("Status isn’t saved", { exact: true })
      await statusNote.waitFor()
      assert.equal(await saveAs(page).isEnabled(), true)
      assert.equal(await saveAs(page).getAttribute("aria-describedby"), await statusNote.getAttribute("id"), "Save as group points at the Status note")
      await saveAs(page).click()
      await page.getByLabel("Name of New group").waitFor()
      const { members } = daemon.group(new URL(page.url()).pathname.split("/").pop())
      assert.deepEqual(members, { sources: { not: false, values: ["acme"] }, countries: { not: false, values: [] }, protocols: { not: false, values: ["vless"] }, include: "edge", exclude: "", box: null })
      await until(async () => JSON.stringify(await namesShown(page, true)) === JSON.stringify(shown), `the group holding ${shown}`)
    } finally {
      await close()
    }
  })

  test("17. All servers shows the rows the daemon's reading of a Name pattern matches, not JavaScript's, and Save as group holds those rows", async () => {
    daemon.addAcme()
    const dash = /\p{Pd}/u
    /* RE2 reads \p{Pd} as the dashes, which no case folds. JavaScript without the u flag reads it as the letters "p{Pd}". */
    daemon.set({ reads: (pattern, name) => (pattern === "\\p{Pd}" ? dash.test(name) : new RegExp(pattern, "i").test(name)) })
    const expected = daemon.catalogue().filter((l) => [l.label, ...l.seen.map((seen) => seen.tag)].some((name) => dash.test(name))).length
    assert.ok(expected > 0 && expected < daemon.catalogue().length, `a pattern that matches some rows: ${expected}`)
    const { page, close } = await open("servers")
    try {
      await row(page, "Amsterdam").waitFor()
      await openFilter(page, "Name")
      await textChip(page, "Name matches").fill("\\p{Pd}")
      await page.keyboard.press("Escape")
      await until(async () => (await page.locator("tbody tr").count()) === expected, `the ${expected} rows the daemon matched`)
      assert.equal(await row(page, "Amsterdam").count(), 0, "a row the daemon doesn't match is hidden")
      const shown = await namesShown(page)
      await saveAs(page).click()
      await page.getByLabel("Name of New group").waitFor()
      const { members } = daemon.group(new URL(page.url()).pathname.split("/").pop())
      assert.equal(members.include, "\\p{Pd}")
      await until(async () => JSON.stringify(await namesShown(page, true)) === JSON.stringify(shown), `the group holding ${shown}`)
    } finally {
      await close()
    }
  })

  test("17. a source refresh that adds a server the Name pattern matches asks the daemon again, and Save as group waits for that answer and holds the rows it then shows", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    try {
      await row(page, "Amsterdam").waitFor()
      await openFilter(page, "Name")
      await textChip(page, "Name matches").fill("edge")
      await page.keyboard.press("Escape")
      await until(async () => (await page.locator("tbody tr").count()) === 6 && (await saveAs(page).isEnabled()), "six rows and Save as group")
      const asked = requests("POST", "api/groups/preview").length
      let release
      const held = new Promise((r) => { release = r })
      await page.route("**/api/groups/preview", async (route) => { await held; await route.continue() })
      const [acmeServer] = daemon.catalogue().filter((l) => l.source === "acme")
      daemon.refreshDocument("acme", { addServer: { ...acmeServer, id: "lw-added", label: "EDGE Added" } })
      await until(async () => (await nav(page).getByRole("link", { name: /All servers/ }).innerText()).includes(String(daemon.catalogue().length)), "the new total")
      await until(async () => await saveAs(page).isDisabled(), "Save as group waits for the new answer")
      release()
      await until(async () => (await page.locator("tbody tr").count()) === 7 && (await saveAs(page).isEnabled()), "the added server shown, and Save as group again")
      assert.equal(requests("POST", "api/groups/preview").length, asked + 1, "the pattern asked once more")
      const shown = await namesShown(page)
      await saveAs(page).click()
      await page.getByLabel("Name of New group").waitFor()
      const { resolved } = daemon.group(new URL(page.url()).pathname.split("/").pop())
      assert.ok(resolved.includes("lw-added"), "the group holds the added server")
      await until(async () => JSON.stringify(await namesShown(page, true)) === JSON.stringify(shown), `the group holding ${shown}`)
    } finally {
      await close()
    }
  })

  test("17. a source refresh while the Name pattern's first answer is on its way asks again over the new list, and Save as group holds the rows it then shows", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    try {
      await row(page, "Amsterdam").waitFor()
      let release
      let computed = false
      const held = new Promise((r) => { release = r })
      await page.route("**/api/groups/preview", async (route) => {
        const response = await route.fetch()
        computed = true
        await held
        await route.fulfill({ response }).catch(() => {})
      }, { times: 1 })
      await openFilter(page, "Name")
      await textChip(page, "Name matches").fill("edge")
      await page.keyboard.press("Escape")
      await until(() => computed, "the daemon answered over the old list")
      const [acmeServer] = daemon.catalogue().filter((l) => l.source === "acme")
      daemon.refreshDocument("acme", { addServer: { ...acmeServer, id: "lw-added", label: "EDGE Added" } })
      await until(async () => (await nav(page).getByRole("link", { name: /All servers/ }).innerText()).includes(String(daemon.catalogue().length)), "the new total")
      release()
      await until(async () => await saveAs(page).isEnabled(), "Save as group")
      const shown = await namesShown(page)
      assert.equal(shown.length, 7, `the added server shown: ${shown}`)
      await saveAs(page).click()
      await page.getByLabel("Name of New group").waitFor()
      const { resolved } = daemon.group(new URL(page.url()).pathname.split("/").pop())
      assert.equal(resolved.length, shown.length, "the group holds the rows that were shown")
    } finally {
      await close()
    }
  })

  test("17. while a source refresh's new server list is on its way, Save as group waits for it, then holds the rows it shows", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers")
    try {
      await row(page, "Amsterdam").waitFor()
      await openFilter(page, "Name")
      await textChip(page, "Name matches").fill("edge")
      await page.keyboard.press("Escape")
      await until(async () => (await page.locator("tbody tr").count()) === 6 && (await saveAs(page).isEnabled()), "six rows and Save as group")
      let release
      let listsHeld = 0
      const held = new Promise((r) => { release = r })
      await page.route((url) => url.pathname.endsWith("/api/servers"), async (route) => { listsHeld++; await held; await route.continue() })
      const [acmeServer] = daemon.catalogue().filter((l) => l.source === "acme")
      daemon.refreshDocument("acme", { addServer: { ...acmeServer, id: "lw-added", label: "EDGE Added" } })
      await until(() => listsHeld > 0, "the new list asked for")
      for (const end = Date.now() + 1500; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
        assert.ok(await saveAs(page).isDisabled(), "Save as group waits for the new list")
      }
      release()
      await until(async () => (await page.locator("tbody tr").count()) === 7 && (await saveAs(page).isEnabled()), "the added server shown, and Save as group again")
      const shown = await namesShown(page)
      await saveAs(page).click()
      await page.getByLabel("Name of New group").waitFor()
      const { resolved } = daemon.group(new URL(page.url()).pathname.split("/").pop())
      assert.equal(resolved.length, shown.length, "the group holds the rows that were shown")
    } finally {
      await close()
    }
  })

  test("17. a source refresh that adds a server a group's Name pattern matches shows it among the group's members", async () => {
    daemon.addAcme()
    const members = { sources: { not: false, values: ["acme"] }, countries: { not: false, values: [] }, protocols: { not: false, values: [] }, include: "edge", exclude: "", box: null }
    daemon.set({ groups: new Map([["edge", groupView("edge", 1, { name: "Edge", members }, [], daemon.catalogue())]]) })
    const { page, close } = await open("servers")
    try {
      const answered = page.waitForResponse((r) => r.url().endsWith("/api/groups/preview"))
      await nav(page).getByRole("link", { name: /Edge/ }).click()
      await answered
      await until(async () => (await namesShown(page, true)).length === 6, "the six servers the rule holds")
      const [acmeServer] = daemon.catalogue().filter((l) => l.source === "acme")
      daemon.refreshDocument("acme", { addServer: { ...acmeServer, id: "lw-added", label: "EDGE Added" } })
      await until(async () => (await namesShown(page, true)).length === 7, "the added server among the members")
    } finally {
      await close()
    }
  })

  test("17. a group's tab shows the servers it doesn't hold after its members, dimmed but for their boxes, so any can be ticked, and a box never moves its row", async () => {
    daemon.set({ groups: new Map([["fr", groupView("fr", 1, { name: "Ticked", members: rule(["aurora"], [], "ticked"), ticked: ["l-fra"] })]]) })
    const { page, close } = await open("groups/fr")
    try {
      await showOthers(page)
      await row(page, "Paris").waitFor()
      const cells = async (n) => (await page.locator(`tbody tr td:nth-child(${n})`).allInnerTexts()).map((x) => x.trim())
      assert.deepEqual((await cells(4)).map((x) => x.split(/\s/)[0]), ["Frankfurt", "Amsterdam", "Paris"])
      const dims = await row(page, "Paris").evaluate((tr, outside) => [tr, ...tr.cells].map((el) => el.className.includes(outside)), OUTSIDE)
      assert.deepEqual(dims, [false, false, ...dims.slice(2).map(() => true)], "a row the group leaves out is dimmed in every cell but its box")
      await boxOf(page, "Paris").click()
      await until(async () => !(await dimmed(page, "Paris")), "a ticked server joins")
      assert.deepEqual(daemon.group("fr").order, ["l-fra"], "the live order does not change")
      await page.waitForTimeout(300)
      assert.deepEqual((await cells(4)).map((x) => x.split(/\s/)[0]), ["Frankfurt", "Amsterdam", "Paris"], "a tick never moves its row")
      for (const filter of ["Picked", "Status"]) assert.equal(await page.getByRole("button", { name: `Filter servers by ${filter}` }).count(), 0, `no ${filter} header on a rule's tab`)
      await boxOf(page, "Paris").click()
      await until(async () => dimmed(page, "Paris"), "an unticked server leaves")
      assert.deepEqual((await cells(4)).map((x) => x.split(/\s/)[0]), ["Frankfurt", "Amsterdam", "Paris"], "an untick never moves its row either")
    } finally {
      await close()
    }
  })

  /** Each row of a group's table as `+Name`, or `-Name` while dimmed, in order. */
  const signedRows = async (page) => (await tableOf(page)).rows.map((r) => `${r[0]}${r.slice(2).split("\n")[0]}`)
  const showsRows = (page, want, why) => until(async () => JSON.stringify(await signedRows(page)) === JSON.stringify(want), why)
  const othersButton = (page) => page.locator("[data-slot=table-foot]").getByRole("button")
  /** Picks one choice of the Selection filter on a group's tab. */
  const pickSelection = async (page, choice) => {
    const dialog = await openFilter(page, "Selection")
    await dialog.getByRole("radio", { name: choice }).click()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "detached" })
  }

  test("17. a stored group's tab keeps the servers outside it behind Show N other servers, which a search, Not selected and a group with none of its own pass; a member ticked out keeps its row; an unsaved filter places its own matches; a new group shows every server", async () => {
    daemon.set({ groups: new Map([
      ["fr", groupView("fr", 1, { name: "Ticked", members: rule(["aurora"], [], "ticked"), ticked: ["l-fra"] })],
      ["two", groupView("two", 1, { name: "Two", members: rule([], ["DE", "NL"]) })],
      ["none", groupView("none", 1, { name: "Nothing", members: rule(["aurora"], [], "ticked") })],
    ]) })
    const { page, close } = await open("groups/fr")
    try {
      const shows = (want, why) => showsRows(page, want, why)
      const others = othersButton(page)
      await shows(["+Frankfurt"], "the group's own")
      assert.equal(await others.innerText(), "Show 2 other servers")
      await others.click()
      await shows(["+Frankfurt", "-Amsterdam", "-Paris"], "and the others, dimmed")
      assert.equal(await others.innerText(), "Hide 2 other servers")
      await others.click()
      await shows(["+Frankfurt"], "hidden again")

      await page.getByPlaceholder("Search").fill("par")
      await shows(["-Paris"], "a search finds one outside")
      assert.equal(await others.count(), 0)
      await page.getByPlaceholder("Search").fill("")
      await shows(["+Frankfurt"], "the search over")

      const selection = await openFilter(page, "Selection")
      await selection.getByRole("radio", { name: /^Not selected/ }).click()
      await page.keyboard.press("Escape")
      await shows(["+Amsterdam", "+Paris", "-Frankfurt"], "Not selected looks among them, its own matches first")
      assert.equal(await others.count(), 0)
      await discardOf(page).click()
      await shows(["+Frankfurt"], "the rule as saved")

      await others.click()
      await boxOf(page, "Paris").click()
      assert.deepEqual(daemon.group("fr").ticked, ["l-fra"])
      await until(async () => (await others.innerText()) === "Hide 1 other server", "one left outside")
      await others.click()
      await shows(["+Frankfurt", "+Paris"], "a server ticked in stays in sight")
      assert.equal(await others.innerText(), "Show 1 other server")
      await boxOf(page, "Frankfurt").click()
      assert.deepEqual(daemon.group("fr").ticked, ["l-fra"])
      await shows(["-Frankfurt", "+Paris"], "a member taken out keeps its row, dimmed")

      await discardOf(page).click()
      await nav(page).getByRole("link", { name: /Two/ }).click()
      await shows(["+Frankfurt", "+Amsterdam"], "another group's own")
      assert.equal(await others.innerText(), "Show 1 other server")
      await pickIn(page, "Country", "Germany")
      await shows(["+Amsterdam"], "an unsaved edit places its own match first, and the member it leaves out goes with the others")
      assert.equal(await others.innerText(), "Show 2 other servers")
      await others.click()
      await shows(["+Amsterdam", "-Frankfurt", "-Paris"], "the rows it leaves out after, in feed order")
      await others.click()
      await discardOf(page).click()
      await shows(["+Frankfurt", "+Amsterdam"], "Discard puts back the saved order")
      assert.equal(await others.innerText(), "Show 1 other server")

      await nav(page).getByRole("link", { name: /Nothing/ }).click()
      await shows(["-Amsterdam", "-Frankfurt", "-Paris"], "a group with none of its own shows every one")
      assert.equal(await others.count(), 0)
      await boxOf(page, "Paris").click()
      await shows(["-Amsterdam", "-Frankfurt", "+Paris"], "and after its first tick, so the next can be")
      assert.equal(await others.innerText(), "Hide 2 other servers")
      await discardOf(page).click()
      await draftGroup(page)
      await shows(["+Amsterdam", "+Frankfurt", "+Paris"], "a new group shows every one")
      assert.equal(await others.count(), 0)
    } finally {
      await close()
    }
  })

  /** Picks a value in a column's filter on a group's tab, a rule edit of the form. */
  const pickIn = async (page, column, option) => {
    const dialog = await openFilter(page, column)
    await dialog.getByRole("option", { name: option }).click()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "detached" })
  }

  test("17. a stored group's unsaved filter edit places the servers it matches first, best score first, and folds the rest behind Show N other servers; a tick while it is unsaved moves no row, and Discard puts back the saved order", async () => {
    daemon.set({ groups: new Map([["french", groupView("french", 1, { name: "French", members: rule([], ["FR"]), ticked: ["l-ams", "l-fra"] })]]) })
    const { page, close } = await open("groups/french")
    try {
      const others = othersButton(page)
      await showsRows(page, ["+Paris"], "the saved rule's own")
      assert.equal(await others.innerText(), "Show 2 other servers")
      await pickIn(page, "Country", /France/)
      await pickIn(page, "Country", /^Netherlands/)
      await pickIn(page, "Country", /Germany/)
      await showsRows(page, ["+Frankfurt", "+Amsterdam"], "the edit's matches first, by score and not in feed order, and the member it leaves out folded")
      assert.equal(await others.innerText(), "Show 1 other server")
      await pickSelection(page, /^Selected/)
      await showsRows(page, ["+Frankfurt", "+Amsterdam"], "Selected over both ticks holds them both")
      await boxOf(page, "Amsterdam").click()
      assert.ok(daemon.group("french").ticked.includes("l-ams"))
      await showsRows(page, ["+Frankfurt", "-Amsterdam"], "an untick while the filters are unsaved dims its row and neither moves nor folds it")
      assert.equal(await others.innerText(), "Show 1 other server")
      await boxOf(page, "Amsterdam").click()
      assert.equal(requests("PUT", "api/groups/french").length, 0)
      await showsRows(page, ["+Frankfurt", "+Amsterdam"], "nor does a tick")
      await discardOf(page).click()
      await showsRows(page, ["+Paris"], "Discard puts back the saved order")
      assert.equal(await others.innerText(), "Show 2 other servers")
    } finally {
      await close()
    }
  })

  test("17. a new group's filter places the servers it matches first, best score first, the rest dimmed below and none hidden; a tick before or while it filters moves no row, and with no filter left the rows go back to feed order", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      const feed = ["Amsterdam", "Frankfurt", "Paris"]
      await showsRows(page, feed.map((n) => `+${n}`), "feed order before anything is chosen")
      await boxOf(page, "Paris").click()
      await showsRows(page, ["-Amsterdam", "-Frankfurt", "+Paris"], "a first tick sets Box is ticked and moves no row")
      await boxOf(page, "Paris").click()
      await showsRows(page, feed.map((n) => `+${n}`), "and its untick none")
      await pickIn(page, "Country", /^Netherlands/)
      await pickIn(page, "Country", /Germany/)
      await showsRows(page, ["+Frankfurt", "+Amsterdam", "-Paris"], "a filter's matches first, by score, the rest dimmed below")
      assert.equal(await othersButton(page).count(), 0, "a new group hides none")
      await boxOf(page, "Paris").click()
      await showsRows(page, ["+Frankfurt", "+Amsterdam", "-Paris"], "a tick while filtering moves no row")
      await boxOf(page, "Paris").click()
      await pickSelection(page, /^Not selected/)
      await showsRows(page, ["+Frankfurt", "+Amsterdam", "-Paris"], "Not selected over no tick holds them both")
      await boxOf(page, "Frankfurt").click()
      await showsRows(page, ["-Frankfurt", "+Amsterdam", "-Paris"], "a tick that takes a server out dims its row and keeps its place")
      await boxOf(page, "Frankfurt").click()
      await showsRows(page, ["+Frankfurt", "+Amsterdam", "-Paris"], "and its untick puts it back where it was")
      await page.getByRole("button", { name: "Remove Selection filter" }).click()
      await page.getByRole("button", { name: "Remove Country filter" }).click()
      await showsRows(page, feed.map((n) => `+${n}`), "no filter left, feed order again")
    } finally {
      await close()
    }
  })
  /** Another writer saves a group's rule, unheard: no event, so the page holds the view from before. */
  const changeGroupUnheard = async (id, members) => {
    const { revision } = await (await fetch(daemon.url + "api/state")).json()
    const g = daemon.group(id)
    daemon.set({ groups: new Map([...daemon.groups().map((x) => [x.id, x]), [id, groupView(id, g.revision + 1, { name: g.name, members }, g.usedBy)]]), revision: revision + 1 })
  }

  test("17. a group's Save with no answer for 30 s ends with Request timed out and Retry in its bar, no toast, and Retry sends the same rule under its key, keeping what was typed since", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora", { clock: true })
    try {
      await row(page, "Paris").waitFor()
      let down = true
      await page.route("**/api/groups/all-aurora", (r) => (r.request().method() === "PUT" && down ? r.abort() : r.continue()))
      await pickIn(page, "Country", /France/)
      await saveButton(page).click()
      assert.equal(await saveButton(page).getAttribute("aria-busy"), "true", "Save is Pending")
      await page.clock.fastForward(31_000)
      const bar = page.locator("[data-slot=draft-bar]")
      await bar.getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await toast(page, "timed out").count(), 0, "the bar says it, and no toast does")
      await pickIn(page, "Protocol", /VLESS/)
      down = false
      await bar.getByRole("button", { name: "Retry", exact: true }).click()
      await until(() => daemon.group("all-aurora").members.countries.values.includes("FR"), "Retry lands the rule")
      assert.equal(new Set(requests("PUT", "api/groups/all-aurora").map((r) => r.idempotencyKey)).size, 1, "under the key every attempt had")
      assert.deepEqual(daemon.group("all-aurora").members.protocols.values, [], "what was typed since wasn't in it")
      await until(async () => (await saveButton(page).isEnabled()) && (await page.getByRole("button", { name: /^Edit Protocol/ }).count()) === 1, "what was typed since stays, to be saved")
    } finally {
      await close()
    }
  })

  test("17. a group Save after no answer checks for another writer before applying the retained edits", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora", { clock: true })
    try {
      await row(page, "Paris").waitFor()
      let drop = true
      const sent = []
      await page.route("**/api/groups/all-aurora", (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        sent.push({ key: r.request().headers()["idempotency-key"], ifMatch: r.request().headers()["if-match"] })
        return drop ? r.abort() : r.continue()
      })
      await pickIn(page, "Country", /France/)
      await saveButton(page).click()
      await page.clock.fastForward(31_000)
      await page.locator("[data-slot=draft-bar]").getByText("Request timed out", { exact: true }).waitFor()
      daemon.changeOwner("group", "all-aurora", { name: "Theirs", revision: daemon.group("all-aurora").revision + 1 })
      await readsAnswered(page, "api/state")
      drop = false
      await saveButton(page).click()
      await until(() => requests("PUT", "api/groups/all-aurora").some((r) => r.status === 412), "Save is still based on the version the draft started with")
      await toast(page, "changed elsewhere").waitFor()
      assert.deepEqual(daemon.group("all-aurora").members.countries.values, [])
      await saveButton(page).click()
      await until(() => daemon.group("all-aurora").members.countries.values.includes("FR"), "the informed Save lands over the new name")
      assert.notEqual(sent.at(-1).key, sent[0].key, "a new write")
      assert.equal(sent.at(-1).ifMatch, `"${daemon.group("all-aurora").revision - 1}"`, "at their revision")
      assert.equal(daemon.group("all-aurora").name, "Theirs", "their name stands")
    } finally {
      await close()
    }
  })

  test("17. a group's rule left after its Save's no answer asks before it goes: Keep editing keeps the typing to save, and Discard takes the Retry with it, saying nothing after", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora", { clock: true })
    try {
      await row(page, "Paris").waitFor()
      await page.route("**/api/groups/all-aurora", (r) => (r.request().method() === "PUT" ? r.abort() : r.continue()))
      await pickIn(page, "Country", /France/)
      await saveButton(page).click()
      await page.clock.fastForward(31_000)
      const noAnswer = page.locator("[data-slot=draft-bar]").getByText("Request timed out", { exact: true })
      await noAnswer.waitFor()
      const ask = page.getByRole("alertdialog", { name: "Discard changes?" })
      await nav(page).getByRole("link", { name: "Events" }).click()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.equal(new URL(page.url()).pathname, BASE + "groups/all-aurora", "Keep editing stays")
      await page.getByRole("button", { name: /^Edit Country/ }).waitFor()
      assert.equal(await saveButton(page).isEnabled(), true, "the rule as typed, to be saved")
      assert.deepEqual(daemon.group("all-aurora").members.countries.values, [], "nothing stored")
      const sent = requests("PUT", "api/groups/all-aurora").length
      await nav(page).getByRole("link", { name: "Events" }).click()
      await ask.getByRole("button", { name: "Discard", exact: true }).click()
      await page.waitForURL(/\/events$/)
      await noAnswer.waitFor({ state: "detached" })
      assert.equal(await toast(page, "timed out").count(), 0, "no toast says it after")
      await page.clock.fastForward(31_000)
      assert.equal(requests("PUT", "api/groups/all-aurora").length, sent, "nothing sent after")
    } finally {
      await close()
    }
  })

  test("17. a group's tab left while its Save is out, then refused, shows its rule as typed when opened again, and the refusal is its toast", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora")
    try {
      await row(page, "Paris").waitFor()
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/groups/all-aurora", async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        await held
        await r.fulfill({ status: 422, contentType: "application/json", headers: { "Sidegate-Revision": "1" }, body: JSON.stringify({ kind: "validation", reason: "sourcesGone", message: "No source left." }) })
      })
      await pickIn(page, "Country", /France/)
      await saveButton(page).click()
      await nav(page).getByRole("link", { name: "Events" }).click()
      await page.waitForURL(/\/events$/)
      release()
      const said = toast(page, "sources removed")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "All Aurora sources removed")
      await nav(page).getByRole("link", { name: /All Aurora/ }).click()
      await page.getByRole("button", { name: /^Edit Country/ }).waitFor()
      assert.equal(await saveButton(page).isEnabled(), true, "the rule as typed, to be saved")
      assert.deepEqual(daemon.group("all-aurora").members.countries.values, [], "nothing stored")
    } finally {
      await close()
    }
  })

  test("17. a group's rename that meets another writer's is a single control's conflict: the name goes back to what is stored, the toast says theirs and mine with Keep mine, and Keep mine renames over the group as stored", async () => {
    const { page, close } = await open("groups/all-aurora")
    try {
      const heading = page.locator("[data-slot=group-heading]")
      const name = heading.locator("button[aria-label^='Rename ']")
      await name.click()
      await heading.getByLabel("Name of All Aurora").fill("Mine")
      let theirs = false
      await page.route("**/api/groups/all-aurora", async (r) => {
        if (r.request().method() === "PUT" && !theirs) {
          theirs = true
          daemon.renameGroup("all-aurora", "Theirs")
        }
        await r.continue()
      })
      await page.keyboard.press("Enter")
      const said = toast(page, "changed to")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "All Aurora changed to Theirs Your value: Mine Keep mine")
      await until(async () => (await name.getAttribute("aria-label")) === "Rename Theirs", "the name goes back to what is stored")
      assert.equal(await page.getByRole("button", { name: /^(Save|Discard)$/ }).count(), 0, "no Save and no Discard")
      const members = daemon.group("all-aurora").members
      await said.getByRole("button", { name: "Keep mine" }).click()
      await until(() => daemon.group("all-aurora").name === "Mine", "Keep mine renames over what is stored")
      await until(async () => (await name.getAttribute("aria-label")) === "Rename Mine", "the heading shows it")
      assert.deepEqual(daemon.group("all-aurora").members, members, "and the rule doesn't move")
    } finally {
      await close()
    }
  })

  test("17. Tab goes from a group's name field to its ✓ and × with the field open, and on past them keeps the draft open unsent, as a press outside does; ✓ saves", async () => {
    const { page, close } = await open("groups/all-aurora")
    try {
      const heading = page.locator("[data-slot=group-heading]")
      const name = heading.getByLabel("Name of All Aurora")
      const focused = () => page.evaluate(() => { const el = document.activeElement; return `${el?.tagName} ${el?.getAttribute("aria-label") ?? ""}`.trim() })
      await heading.locator("button[aria-label^='Rename ']").click()
      await name.fill("Mine")
      await page.keyboard.press("Tab")
      assert.equal(await focused(), "BUTTON Save name", "Tab reaches ✓")
      assert.equal(await name.inputValue(), "Mine", "the field stays open")
      await page.keyboard.press("Tab")
      assert.equal(await focused(), "BUTTON Cancel", "Tab reaches ×")
      assert.equal(await name.inputValue(), "Mine", "the field still open")
      assert.equal(requests("PUT", "api/groups/all-aurora").length, 0, "nothing saved yet")
      await page.keyboard.press("Tab")
      assert.doesNotMatch(await focused(), /Save name|Cancel|^INPUT/, "the keys go on")
      assert.equal(await name.inputValue(), "Mine", "Tab past × keeps the draft open")
      await name.fill("Ours")
      await page.locator("[data-slot=main] h1").first().click()
      assert.equal(await name.inputValue(), "Ours", "a press outside keeps it open too")
      assert.equal(requests("PUT", "api/groups/all-aurora").length, 0, "nothing sent by leaving the field")
      await heading.getByRole("button", { name: "Save name" }).click()
      await until(() => daemon.group("all-aurora").name === "Ours", "✓ saves")
      await heading.locator("button[aria-label='Rename Ours']").waitFor()
    } finally {
      await close()
    }
  })

  test("17. an Enter held through a group's rename saves once and leaves the field closed, the keys on Rename", async () => {
    const { page, close } = await open("groups/all-aurora")
    try {
      const heading = page.locator("[data-slot=group-heading]")
      await heading.locator("button[aria-label^='Rename ']").click()
      await heading.getByLabel("Name of All Aurora").fill("Mine")
      await page.keyboard.down("Enter")
      for (const stop = Date.now() + 600; Date.now() < stop;) { await page.keyboard.down("Enter"); await page.waitForTimeout(30) }
      await page.keyboard.up("Enter")
      await until(() => daemon.group("all-aurora").name === "Mine", "the rename lands")
      await until(async () => (await page.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Rename Mine", "the keys on Rename")
      assert.equal(await heading.getByRole("textbox").count(), 0, "the held Enter opens no field again")
      assert.equal(requests("PUT", "api/groups/all-aurora").length, 1, "one rename")
    } finally {
      await close()
    }
  })

  test("17. a group's rename beside rule edits saves the name alone, over the rule as stored, and the edits stay to be saved", async () => {
    seedGroups()
    const { page, close } = await open("groups/germany")
    try {
      await row(page, "Frankfurt").waitFor()
      await pickIn(page, "Protocol", /VLESS/)
      await boxOf(page, "Frankfurt").click()
      const heading = page.locator("[data-slot=group-heading]")
      await heading.locator("button[aria-label^='Rename ']").click()
      await heading.getByLabel("Name of Germany").fill("Deutschland")
      await page.keyboard.press("Enter")
      await until(() => daemon.group("germany").name === "Deutschland", "the rename lands at once")
      assert.deepEqual(daemon.group("germany").members.protocols.values, [], "with the rule as stored")
      assert.deepEqual(daemon.group("germany").ticked, [], "with the selection as stored")
      await until(async () => (await saveButton(page).isEnabled()), "the rule's edit stays, to be saved")
      await saveButton(page).click()
      await until(() => daemon.group("germany").members.protocols.values.length === 1, "Save lands the rule")
      assert.equal(daemon.group("germany").name, "Deutschland", "over the new name")
      assert.deepEqual(daemon.group("germany").ticked, ["l-fra"])
    } finally {
      await close()
    }
  })

  test("17. a group's Save whose conflict leaves no difference is no conflict: another writer stored the same rule, and the form settles with no toast", async () => {
    seedGroups()
    const { page, close } = await open("groups/germany")
    try {
      await row(page, "Frankfurt").waitFor()
      await pickIn(page, "Protocol", /VLESS/)
      const mine = { ...daemon.group("germany").members, protocols: among(["vless"]) }
      let theirs = false
      await page.route("**/api/groups/germany", async (r) => {
        if (r.request().method() === "PUT" && !theirs) {
          theirs = true
          await changeGroupUnheard("germany", mine)
        }
        await r.continue()
      })
      await saveButton(page).click()
      await until(() => requests("PUT", "api/groups/germany").some((r) => r.status === 412), "the daemon finds another writer's")
      await saveBar(page).waitFor({ state: "detached" })
      await page.waitForTimeout(300)
      assert.equal(await toast(page, "").count(), 0, "nothing to say")
      assert.equal(requests("PUT", "api/groups/germany").length, 1)
    } finally {
      await close()
    }
  })

  test("17. a group's Save over a rule another writer saved is a conflict: untouched filters take what is stored, the draft stays, and one toast names the filters that moved, never their chips", async () => {
    seedGroups()
    const { page, close } = await open("groups/germany")
    try {
      await row(page, "Frankfurt").waitFor()
      await pickIn(page, "Source", /Aurora/)
      await changeGroupUnheard("germany", { ...rule(["acme"], ["NL"]), protocols: among(["vless"]) })
      await saveButton(page).click()
      const said = toast(page, "changed elsewhere")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "Germany changed elsewhere Source filter · Save again to apply", "the touched filter that moved, by name, and no chip")
      assert.equal(await said.getByRole("button", { name: /Keep mine|Retry/ }).count(), 0, "Save is the one fix")
      await until(async () => (await page.getByRole("button", { name: /^Edit Country/ }).innerText()).includes("Netherlands"), "the untouched Country takes what is stored")
      assert.match(await page.getByRole("button", { name: /^Edit Source/ }).innerText(), /Aurora/, "the draft stays")
      assert.equal(await saveButton(page).isEnabled(), true)
      await saveButton(page).click()
      await until(() => daemon.group("germany").members.sources.values.includes("aurora"), "Save sends the draft over what is stored")
      assert.deepEqual(daemon.group("germany").members.countries.values, ["NL"], "the other writer's Country stands")
      await said.waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("17. Discard after a Save that got no answer takes the bar's Retry with it, and nothing is sent after", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora", { clock: true })
    try {
      await row(page, "Paris").waitFor()
      await page.route("**/api/groups/all-aurora", (r) => (r.request().method() === "PUT" ? r.abort() : r.continue()))
      await pickIn(page, "Country", /France/)
      await saveButton(page).click()
      await page.clock.fastForward(31_000)
      const noAnswer = page.locator("[data-slot=draft-bar]").getByText("Request timed out", { exact: true })
      await noAnswer.waitFor()
      const sent = requests("PUT", "api/groups/all-aurora").length
      await saveBar(page).getByRole("button", { name: "Discard", exact: true }).click()
      await noAnswer.waitFor({ state: "detached" })
      assert.equal(await toast(page, "timed out").count(), 0, "no toast says it")
      await saveBar(page).waitFor({ state: "hidden" })
      await page.clock.fastForward(31_000)
      assert.equal(requests("PUT", "api/groups/all-aurora").length, sent, "nothing sent after")
    } finally {
      await close()
    }
  })

  test("17. leaving a group asks about both selection and filter edits, and Discard drops them", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora")
    try {
      await row(page, "Paris").waitFor()
      await boxOf(page, "Paris").click()
      await saveBar(page).waitFor()
      await nav(page).getByRole("link", { name: "Events" }).click()
      await page.getByRole("alertdialog").getByRole("button", { name: "Discard", exact: true }).click()
      await page.waitForURL(/\/events$/)
      assert.deepEqual(daemon.group("all-aurora").ticked, [], "leaving did not save the selection")
      await page.goBack()
      await page.waitForURL(/\/groups\/all-aurora$/)
      await row(page, "Paris").waitFor()
      await pickIn(page, "Country", /France/)
      await saveBar(page).waitFor()
      const ask = page.getByRole("alertdialog", { name: "Discard changes?" })
      await nav(page).getByRole("link", { name: "Events" }).click()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.equal(new URL(page.url()).pathname, BASE + "groups/all-aurora", "Keep editing stays")
      assert.equal(await saveButton(page).isEnabled(), true, "with the edit still to save")
      await nav(page).getByRole("link", { name: "Events" }).click()
      await ask.getByRole("button", { name: "Discard", exact: true }).click()
      await page.waitForURL(/\/events$/)
      await page.goBack()
      await page.waitForURL(/\/groups\/all-aurora$/)
      await row(page, "Paris").waitFor()
      assert.equal(await saveBar(page).count(), 0, "the edit left with the page")
      assert.equal(requests("PUT", "api/groups/all-aurora").length, 0, "and nothing of it was saved")
    } finally {
      await close()
    }
  })

  for (const width of [1280, 390]) {
    test(`17. at ${width} px a group's tab counts its members alone at its filter line's end, and an edit's Discard and Save stand in the draft bar at the page's bottom, the filter line unmoved`, async () => {
      seedGroups()
      const { page, close } = await open("groups/all-aurora", { width })
      try {
        await row(page, "Paris").waitFor()
        const count = page.getByText(/^\d+ servers?$/)
        await page.getByText("3 servers", { exact: true }).waitFor()
        assert.equal(await saveBar(page).count(), 0, "with no Save")
        assert.equal(await page.locator("[data-slot=draft-bar]").count(), 0, "and no draft bar")
        const filter = page.getByRole("button", { name: "Filter", exact: true })
        const search = page.locator("[data-slot=main] [data-slot=input-group]")
        const middle = async (el) => { const b = await el.boundingBox(); return b.y + b.height / 2 }
        const placed = async () => {
          const [s, f, c] = [await middle(search), await middle(filter), await middle(count)]
          assert.ok(Math.abs(s - f) < 2, "Filter beside Search")
          if (width === 1280) assert.ok(Math.abs(c - f) < 2, "the count on Filter's own line")
          else assert.ok(c > f + 16, "the count under Search and Filter")
        }
        await placed()
        const end = async () => { const b = await count.boundingBox(); return Math.round(b.x + b.width) }
        const table = await page.getByRole("table", { name: "Servers" }).boundingBox()
        assert.ok(Math.abs(await end() - table.x - table.width) < 2, "at its end")
        const at = await end()
        const filterAt = await filter.boundingBox()
        const dialog = await openFilter(page, "Country")
        await dialog.getByRole("option", { name: /France/ }).click()
        await page.keyboard.press("Escape")
        await page.getByText("1 server", { exact: true }).waitFor()
        await saveBar(page).waitFor()
        assert.deepEqual(await filter.boundingBox(), filterAt, "Filter stays where it stood")
        await placed()
        assert.equal(await end(), at, "which keeps its end")
        const bar = page.locator("[data-slot=draft-bar]")
        assert.equal(await bar.getByRole("group", { name: "Unsaved changes" }).count(), 1, "Discard and Save in the draft bar")
        await bar.getByText("Unsaved changes", { exact: true }).waitFor()
        const [barAt, main, rows] = await Promise.all([bar.boundingBox(), page.locator("[data-slot=main]").boundingBox(), page.getByRole("table", { name: "Servers" }).boundingBox()])
        assert.ok(Math.abs(barAt.y + barAt.height - (main.y + main.height)) < 2, `the bar at the page's bottom: ${barAt.y + barAt.height} of ${main.y + main.height}`)
        assert.ok(barAt.y >= rows.y + rows.height, "below the table, over none of its rows")
        assert.ok(barAt.x <= main.x + 1 && barAt.x + barAt.width >= main.x + main.width - 1, "across the page's width")
        await discardOf(page).click()
        await saveBar(page).waitFor({ state: "hidden" })
        assert.equal(await bar.count(), 0, "the bar goes with the edit")
        await page.getByText("3 servers", { exact: true }).waitFor()
      } finally {
        await close()
      }
    })
  }

  test("17. with four filters, chips wrap flush-left under Search with the count on their last row, and on a phone Search and Filter fill row 1", async () => {
    daemon.addAcme()
    const among = (values) => ({ not: false, values })
    const members = { sources: among([]), countries: among(["DE"]), protocols: among(["vless"]), include: "asdsad", exclude: "", box: "ticked" }
    daemon.set({ groups: new Map([["four", groupView("four", 1, { name: "Germany", members }, [], daemon.catalogue())]]) })
    const { page, close } = await open("groups/four", { width: 960 })
    try {
      await page.getByText("0 servers", { exact: true }).waitFor()
      const search = page.locator("[data-slot=main] [data-slot=input-group]")
      const filter = page.getByRole("button", { name: "Filter", exact: true })
      const count = page.getByText("0 servers", { exact: true })
      const chips = page.locator('[aria-label="Filters"] > [aria-label$=" filter"]')
      const mid = (b) => b.y + b.height / 2

      /* Search, Filter, and the first chip share row 1; wrapped chips align flush-left with Search and share the last row with the count. */
      for (const width of [960, 768]) {
        await page.setViewportSize({ width, height: 800 })
        const [ws, wf, wc, wChips] = await Promise.all([search.boundingBox(), filter.boundingBox(), count.boundingBox(), chips.evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height } }))])
        assert.equal(wChips.length, 4)
        assert.ok(Math.abs(ws.y - wf.y) < 1 && Math.abs(wf.y - wChips[0].y) < 1, `${width}px: Search, Filter and chip 1 share row 1`)
        const wrapped = wChips.filter((c) => c.y > ws.y + ws.height / 2)
        assert.ok(wrapped.length > 0, `${width}px: later chips wrap onto row 2`)
        assert.ok(Math.abs(wrapped[0].x - ws.x) < 1, `${width}px: wrapped chip starts flush-left under Search (${wrapped[0].x} vs ${ws.x})`)
        assert.ok(Math.abs(mid(wc) - mid(wrapped[wrapped.length - 1])) < 2, `${width}px: count shares the last chip row`)
      }

      /* A phone (470 and 390 px): Search and Filter fill row 1, and the chips start 8px under them, the count on their last row or its own. */
      for (const width of [470, 390]) {
        await page.setViewportSize({ width, height: 800 })
        const [ns, nf, nc, nChips] = await Promise.all([search.boundingBox(), filter.boundingBox(), count.boundingBox(), chips.evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height } }))])
        assert.ok(Math.abs(mid(nf) - mid(ns)) < 1 && Math.abs(nf.x - (ns.x + ns.width) - 8) < 1, `${width}px: Filter ends row 1 beside Search`)
        assert.ok(Math.abs(nChips[0].y - (ns.y + ns.height) - 8) < 1.5 && Math.abs(nChips[0].x - ns.x) < 1, `${width}px: chip 1 starts row 2, 8px under Search (${nChips[0].y - (ns.y + ns.height)})`)
        assert.ok(mid(nc) > mid(nChips.at(-1)) - 1 && Math.abs(nc.x + nc.width - (nf.x + nf.width)) < 1, `${width}px: the count ends the last line`)
      }
    } finally {
      await close()
    }
  })

  test("17. Save as group ends its line at the right edge, 8px after the count, and drops alone where both don't fit", async () => {
    daemon.addAcme()
    const { page, close } = await open("servers?country=DE", { width: 1024 })
    try {
      const bar = page.locator("[data-slot=filter-controls]")
      const [count, save] = [bar.getByRole("status"), saveAs(page)]
      const parts = { Search: bar.locator("[data-slot=input-group]"), Filter: bar.locator("[data-filter-add]"), Germany: page.getByRole("group", { name: "Country filter" }), count, save }
      await save.waitFor()
      for (const [width, lines] of [
        [1024, ["Search · Filter · Germany · count · save"]],
        [850, ["Search · Filter · Germany · count", "save"]],
        [430, ["Search · Filter", "Germany · count · save"]],
      ]) {
        await page.setViewportSize({ width, height: 800 })
        assert.deepEqual(await linesOf(parts), lines, `${width} px`)
        const [line, words, button] = [await bar.boundingBox(), await count.boundingBox(), await save.boundingBox()]
        const edge = line.x + line.width
        assert.ok(Math.abs(button.x + button.width - edge) < 1, `${width} px: Save as group at the right edge`)
        assert.ok(Math.abs(words.x + words.width - (width === 850 ? edge : button.x - 8)) < 1, `${width} px: the count's words end before it, or at the edge of a line without it`)
      }
    } finally {
      await close()
    }
  })

  test("17. a group's tab counts no members before its servers are read", async () => {
    const { page, release, close } = await openHolding("groups/all-aurora", "api/servers")
    try {
      await page.locator("[data-slot=pending-row]").first().waitFor()
      await page.waitForTimeout(300)
      assert.equal(await page.getByText(/^\d+ servers?$/).count(), 0)
      await release()
      await page.getByText("3 servers", { exact: true }).waitFor()
    } finally {
      await close()
    }
  })

  test("17. Protocol is set from its header and saved in a group's rule", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora")
    try {
      await row(page, "Paris").waitFor()
      const dialog = await openFilter(page, "Protocol")
      await dialog.getByRole("radio", { name: "is none of" }).click()
      await dialog.getByRole("option", { name: /VLESS/ }).click()
      await page.keyboard.press("Escape")
      await page.getByRole("group", { name: "Protocol filter" }).getByText("is not").waitFor()
      await saveButton(page).click()
      await until(() => daemon.group("all-aurora").members.protocols.values.length === 1, "the saved rule")
      assert.deepEqual(daemon.group("all-aurora").members.protocols, { not: true, values: ["vless"] })
    } finally {
      await close()
    }
  })

  /** A filter's options as they read, "France 1", in order. */
  const optionWords = async (dialog) => (await dialog.getByRole("option").allInnerTexts()).map((x) => x.replace(/\s+/g, " ").trim())
  const chipWords = async (page, column) => (await page.getByRole("button", { name: `Edit ${column} filter` }).innerText()).replace(/\s+/g, " ").trim()

  test("17. Protocol offers all seven, those a server has first and the rest after a line, and one no server has can be saved in a rule", async () => {
    seedGroups()
    const aurora = daemon.catalogue()
    daemon.set({ catalogue: aurora.map((s, i) => (i === 0 ? { ...s, protocol: "trojan" } : s)) })
    const { page, close } = await open("groups/all-aurora")
    try {
      await row(page, "Paris").waitFor()
      const dialog = await openFilter(page, "Protocol")
      assert.deepEqual(await optionWords(dialog), ["Trojan 1", `VLESS ${aurora.length - 1}`, "HTTP 0", "Hysteria2 0", "Shadowsocks 0", "SOCKS 0", "VMess 0"])
      assert.deepEqual(await dialog.locator("[data-slot=command-group]").evaluateAll((groups) => groups.map((g) => g.querySelectorAll("[role=option]").length)), [2, 5])
      assert.equal(await dialog.locator("[data-slot=command-separator]").count(), 1)
      assert.equal(await dialog.getByRole("group", { name: "Regions" }).count(), 0, "only Country has regions")
      await dialog.getByRole("option", { name: /^Hysteria2/ }).click()
      await page.keyboard.press("Escape")
      await until(async () => (await chipWords(page, "Protocol")) === "Protocol is Hysteria2", "the chip")
      await saveButton(page).click()
      await until(() => daemon.group("all-aurora").members.protocols.values.length === 1, "the saved rule")
      assert.deepEqual(daemon.group("all-aurora").members.protocols, { not: false, values: ["hysteria2"] })
    } finally {
      await close()
    }
  })

  test("17. Country offers every country, those a server has first by name and the rest by name after a line; one no server has is found, saved in a rule and still there after a reload", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora")
    try {
      await row(page, "Paris").waitFor()
      const dialog = await openFilter(page, "Country")
      const words = await optionWords(dialog)
      assert.deepEqual(words.slice(0, 5), ["France 1", "Germany 1", "Netherlands 1", "Afghanistan 0", "Åland Islands 0"])
      assert.equal(words.length, 250)
      assert.equal(new Set(words).size, 250, "each once")
      assert.ok(words.slice(3).every((w) => w.endsWith(" 0")))
      assert.deepEqual(words.slice(3), words.slice(3).toSorted((a, b) => a.localeCompare(b, "en")))
      assert.equal(await dialog.locator("[data-slot=command-separator]").count(), 1)
      const muted = await dialog.evaluate((el) => {
        const colour = (w) => getComputedStyle([...el.querySelectorAll("[role=option]")].find((o) => o.textContent.startsWith(w))).color
        return colour("Afghanistan") !== colour("Netherlands")
      })
      assert.ok(muted, "one no server has is muted")
      const search = dialog.getByRole("combobox", { name: "Search country" })
      await search.fill("Japan")
      await until(async () => (await optionWords(dialog)).join() === "Japan 0", "Japan alone")
      await page.keyboard.press("Enter")
      await until(async () => (await dialog.getByRole("option", { name: /^Japan/ }).getAttribute("aria-checked")) === "true", "Enter ticks Japan")
      await page.keyboard.press("Escape")
      await until(async () => (await chipWords(page, "Country")) === "Country is Japan", "the chip")
      await saveButton(page).click()
      await until(() => daemon.group("all-aurora").members.countries.values.length === 1, "the saved rule")
      assert.deepEqual(daemon.group("all-aurora").members.countries, { not: false, values: ["JP"] })
      await page.reload()
      await until(async () => (await chipWords(page, "Country")) === "Country is Japan", "the chip after a reload")
      assert.deepEqual((await optionWords(await openFilter(page, "Country"))).slice(0, 4), words.slice(0, 4), "a pick moves no option")
    } finally {
      await close()
    }
  })

  test("17. a Country search's matches of both parts are one list, and emptying it puts every option back where it was, from the top", async () => {
    const { page, close } = await open("servers")
    try {
      const dialog = await openFilter(page, "Country")
      await dialog.getByRole("option").first().waitFor()
      const words = await optionWords(dialog)
      const search = dialog.getByRole("combobox", { name: "Search country" })
      for (const [typed, best] of [["ger", "Germany 1"], ["us", "United States 0"], ["Switzerland", "Switzerland 0"]]) {
        await search.fill(typed)
        await until(async () => (await optionWords(dialog))[0] === best, `${best} first for ${typed}`)
        assert.equal(await dialog.locator("[data-slot=command-separator]").count(), 0, "no line among the matches")
        await search.fill("")
        await until(async () => (await optionWords(dialog)).length === words.length, "every option")
        assert.deepEqual(await optionWords(dialog), words, `after ${typed}`)
        await page.waitForTimeout(100)
        assert.equal(await dialog.locator("[data-slot=command-list]").evaluate((l) => l.scrollTop), 0, `at the top after ${typed}`)
      }
    } finally {
      await close()
    }
  })

  test("17. a server's country code that is no country's is still offered, with those servers have", async () => {
    daemon.set({ catalogue: [server("l-eu", "Anywhere", "EU", 12), server("l-par", "Paris", "FR", 19)] })
    const { page, close } = await open("servers")
    try {
      await row(page, "Paris").waitFor()
      const words = await optionWords(await openFilter(page, "Country"))
      assert.deepEqual(words.slice(0, 3), ["European Union 1", "France 1", "Afghanistan 0"])
      assert.equal(words.length, 251)
    } finally {
      await close()
    }
  })

  test("17. a region picks all its countries with one press and drops them with another, leaving the rest; the chip names a region picked exactly, and counts otherwise", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora")
    try {
      await row(page, "Paris").waitFor()
      const dialog = await openFilter(page, "Country")
      const regions = dialog.getByRole("group", { name: "Regions" })
      const region = (name) => regions.getByRole("button", { name, exact: true })
      const pressed = () => regions.getByRole("button").evaluateAll((bs) => bs.filter((b) => b.ariaPressed === "true").map((b) => b.textContent))
      const chip = async (words) => until(async () => (await page.getByRole("button", { name: "Edit Country filter" }).count()) === 1 && (await chipWords(page, "Country")) === words, words)
      const ticked = (name) => dialog.getByRole("option", { name }).getAttribute("aria-checked")
      const all = await optionWords(dialog)
      assert.deepEqual(await regions.getByRole("button").allInnerTexts(), ["EU", "Europe"])
      assert.equal(new Set(await regions.getByRole("button").evaluateAll((bs) => bs.map((b) => b.getBoundingClientRect().top))).size, 1, "on one line")
      assert.deepEqual(await pressed(), [])

      await region("EU").click()
      await chip("Country is any of EU")
      assert.equal(await dialog.locator('[role=option][aria-checked="true"]').count(), 27)
      assert.deepEqual(await pressed(), ["EU"])
      assert.deepEqual(await optionWords(dialog), all, "a pick moves no option")
      await dialog.getByRole("option", { name: /^Germany/ }).click()
      await chip("Country is any of 26 selected")
      assert.deepEqual(await pressed(), [])
      await region("EU").click()
      await chip("Country is any of EU")
      assert.equal(await ticked(/^Germany/), "true", "the press completes it")
      await dialog.getByRole("option", { name: /^Japan/ }).click()
      await chip("Country is any of 28 selected")
      assert.deepEqual(await pressed(), ["EU"], "all of it is still picked")
      await region("EU").click()
      await chip("Country is Japan")
      assert.deepEqual([await ticked(/^Japan/), await ticked(/^Germany/)], ["true", "false"], "what is outside it stays")
      await dialog.getByRole("option", { name: /^Japan/ }).click()
      await page.getByRole("button", { name: "Edit Country filter" }).waitFor({ state: "detached" })

      await dialog.getByRole("radio", { name: "is none of" }).click()
      await region("Europe").click()
      await chip("Country is none of Europe")
      assert.deepEqual(await pressed(), ["EU", "Europe"])
      await dialog.getByRole("option", { name: /^Russia/ }).click()
      await chip("Country is none of 45 selected")
      await dialog.getByRole("option", { name: /^Russia/ }).click()
      await chip("Country is none of Europe")
      await page.keyboard.press("Escape")
      await saveButton(page).click()
      await until(() => daemon.group("all-aurora").members.countries.values.length === 46, "the saved rule")
      assert.equal(daemon.group("all-aurora").members.countries.not, true)
      await page.reload()
      await chip("Country is none of Europe")
    } finally {
      await close()
    }
  })

  test("17. a group's Save goes from the draft straight to the saved rule, never back to the old one", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora")
    try {
      await row(page, "Paris").waitFor()
      const old = await tableOf(page)
      const dialog = await openFilter(page, "Country")
      await dialog.getByRole("option", { name: /France/ }).click()
      await page.keyboard.press("Escape")
      await page.getByText("1 server", { exact: true }).waitFor()
      await until(() => saveButton(page).isEnabled(), "Save to come on")
      await page.waitForTimeout(400)
      const drafted = await tableOf(page)
      daemon.set({ readDelay: { "api/state": 800 } })
      await recordTables(page)
      await saveButton(page).click()
      await until(() => daemon.group("all-aurora").members.countries.values.length === 1, "the saved rule")
      await saveBar(page).waitFor({ state: "hidden" })
      await readsAnswered(page, "api/state")
      const tables = await tablesSeen(page)
      const saved = tables.at(-1)
      assert.equal(drafted.count, "1 server")
      assert.ok(tables.every((t) => t.count === drafted.count), `the new count stays, never the old count: ${JSON.stringify(tables)}`)
      const rule = ({ chips, rows }) => JSON.stringify({ chips, rows })
      assert.ok(!tables.some((t) => t.rows.join() === old.rows.join() || t.chips.join() === old.chips.join()), `never the old rule: ${JSON.stringify(tables)}`)
      assert.ok(tables.every((t) => rule(t) === rule(drafted) || rule(t) === rule(saved)), `the draft, then the saved rule, and nothing between: ${JSON.stringify(tables)}`)
    } finally {
      await close()
    }
  })

  test("17. a group edited back to its old rule while the page's read still holds that rule is unsaved, not saved", async () => {
    seedGroups()
    const { page, close } = await open("groups/all-aurora")
    try {
      await row(page, "Paris").waitFor()
      const france = async () => {
        const dialog = await openFilter(page, "Country")
        await dialog.getByRole("option", { name: /France/ }).click()
        await page.keyboard.press("Escape")
      }
      await france()
      await until(() => saveButton(page).isEnabled(), "Save to come on")
      daemon.set({ readDelay: { "api/state": 3000 } })
      await saveButton(page).click()
      await until(() => daemon.group("all-aurora").members.countries.values.length === 1, "France saved")
      await saveBar(page).waitFor({ state: "hidden" })
      await france()
      await saveBar(page).waitFor({ timeout: 1000 })
      await readsAnswered(page, "api/state")
      assert.ok(await saveBar(page).isVisible(), "still unsaved once the read brings France")
      daemon.set({ readDelay: {} })
      await until(() => saveButton(page).isEnabled(), "Save to come on")
      await saveButton(page).click()
      await until(() => daemon.group("all-aurora").members.countries.values.length === 0, "the old rule saved again")
    } finally {
      await close()
    }
  })

  test("17. a group's Delete lists the slot using it; a refusal for a slot that came to use it meanwhile is that slot's row, with no toast; with none left the group goes", async () => {
    seedGroups()
    const { page, close } = await open("groups/mine")
    try {
      await page.getByRole("button", { name: "Delete Mine" }).click()
      const dialog = page.getByRole("alertdialog")
      await dialog.getByRole("region", { name: "Used by" }).getByText("EU", { exact: true }).waitFor()
      assert.equal(await dialog.getByRole("button", { name: "Delete", exact: true }).isDisabled(), true)
      assert.equal(await dialog.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby"))?.textContent), "Used by 1 connection. Choose a new exit for each item before deleting. Each change saves immediately.",
        "opened on Cancel, it is described by why Delete waits")
      await dialog.getByRole("button", { name: "Cancel" }).click()
      await dialog.waitFor({ state: "detached" })
      assert.ok(daemon.group("mine"))
      await page.goto(daemon.url + "groups/germany")
      await page.getByRole("button", { name: "Delete Germany" }).click()
      assert.deepEqual((await dialog.innerText()).split("\n").map((l) => l.trim()).filter(Boolean), ["Delete Germany?", "Cancel", "Delete"], "free: the title and the buttons")
      daemon.changeSlot("eu", { exit: { kind: "group", group: "germany" } }, { announce: false })
      await dialog.getByRole("button", { name: "Delete", exact: true }).click()
      const usedBy = dialog.getByRole("region", { name: "Used by" })
      await usedBy.getByText("EU", { exact: true }).waitFor()
      assert.equal(await toast(page, "").count(), 0, "the refusal is EU's row, with no toast")
      assert.ok(daemon.group("germany"))
      await usedBy.getByRole("combobox", { name: "Exit of EU" }).click()
      await page.locator("[data-radix-popper-content-wrapper]").locator('[data-value="direct"]').click()
      await usedBy.waitFor({ state: "detached" })
      await dialog.getByRole("button", { name: "Delete", exact: true }).click()
      await until(() => new URL(page.url()).pathname === BASE + "servers", "back to All servers")
      await nav(page).locator(`a[href$="/groups/germany"]`).waitFor({ state: "detached" })
      assert.equal(daemon.group("germany"), undefined)
    } finally {
      await close()
    }
  })

  test("17. a group's Delete refused for a slot whose read lands older than the refusal reads the view again until EU's row stands, Delete held back", () =>
    deleteRefusedOverAnOldRead("groups/all-aurora", "All Aurora", { kind: "group", group: "all-aurora" }))

  test("a group's Delete pressed over a view another writer has outdated deletes nothing, and asks again over what is stored", () =>
    staleDeleteAsksAgain("groups/all-aurora", "All Aurora", (name) => daemon.renameGroup("all-aurora", name), () => daemon.group("all-aurora")))

  test("17. a group's rename, its rule's Save and its Delete are one write: while one is out the others take no press, and only the one pressed is Pending", async () => {
    seedGroups()
    const { page, close } = await open("groups/germany")
    try {
      await row(page, "Frankfurt").waitFor()
      const heading = page.locator("[data-slot=group-heading]")
      const name = heading.locator("button[aria-label^='Rename ']")
      const remove = heading.locator("button[aria-label^='Delete ']")
      const door = holdWrites(page, "**/api/groups/germany")
      await door.install()
      await name.click()
      await heading.getByLabel("Name of Germany").fill("Deutschland")
      await page.keyboard.press("Enter")
      await until(async () => (await name.getAttribute("aria-busy")) === "true", "the rename is Pending")
      assert.equal(await remove.isDisabled(), true, "Delete waits while the rename is out")
      await door.release()
      await until(() => daemon.group("germany").name === "Deutschland", "the rename lands")
      await until(async () => (await name.getAttribute("aria-busy")) === null && (await remove.isEnabled()), "the rename landed, both take a press")

      await pickIn(page, "Protocol", /VLESS/)
      await saveButton(page).click()
      await until(async () => (await saveButton(page).getAttribute("aria-busy")) === "true", "Save is Pending")
      assert.equal(await name.getAttribute("aria-busy"), null, "the name isn't Pending for the rule's Save")
      assert.equal(await name.isDisabled(), true, "and takes no press")
      assert.equal(await remove.isDisabled(), true, "nor does Delete")
      await door.release()
      await until(() => daemon.group("germany").members.protocols.values.length === 1, "the rule lands")

      await until(() => remove.isEnabled(), "Save landed, Delete takes a press")
      await remove.click()
      const dialog = page.getByRole("alertdialog")
      const confirm = dialog.getByRole("button", { name: "Delete", exact: true })
      await until(() => confirm.isEnabled(), "Delete enables")
      await confirm.click()
      await until(async () => (await confirm.getAttribute("aria-busy")) === "true", "Delete is Pending")
      assert.equal(await name.getAttribute("aria-busy"), null, "the name isn't Pending for the Delete")
      assert.equal(await name.isDisabled(), true, "and takes no press")
      await door.release()
      await page.waitForURL(/\/servers$/)
      assert.equal(daemon.group("germany"), undefined)
    } finally {
      await close()
    }
  })

  test("17. a device that says it is offline still asks what a rule matches, and a rule nothing answers for 30 s no longer holds Save", async () => {
    daemon.setGateway({ row: gatewayRow(1, { kind: "group", group: "all-aurora" }) })
    const { page, close } = await open("groups/all-aurora", { clock: true })
    try {
      await rowOf(page, "Paris").waitFor()
      /* The gateway on a LAN is reached with no Internet, and no Internet is what a browser's offline says. */
      await page.evaluate(() => { window.dispatchEvent(new Event("offline")) })
      const matches = async (text) => {
        await textChip(page, "Name matches").fill(text)
        await page.clock.runFor(1_000)
      }
      await openFilter(page, "Name")
      await matches("Paris")
      await page.getByText("1 server", { exact: true }).waitFor()
      await until(() => saveButton(page).isEnabled(), "Save once it is answered")
      await page.route("**/api/groups/preview", () => {})
      await matches("Frankfurt")
      await until(() => saveButton(page).isDisabled(), "Save waits, since the gateway could be left with no server")
      await page.clock.runFor(31_000)
      await until(() => saveButton(page).isEnabled(), "Save once the question has failed")
    } finally {
      await close()
    }
  })

  test("17. a stored group's rule with a pattern Go refuses keeps Save off, and nothing beside it", async () => {
    const { page, close } = await open("groups/all-aurora")
    try {
      await rowOf(page, "Paris").waitFor()
      await openFilter(page, "Name")
      await textChip(page, "Name matches").fill("(")
      const reason = page.getByRole("dialog").locator("[data-slot=field-error]")
      await until(async () => (await reason.count()) === 1 && (await reason.innerText()) === "Missing closing )", "Go's cause under the pattern")
      assert.equal(await saveButton(page).isDisabled(), true, "Save disabled while a filter is refused")
      assert.equal(await page.getByText(/^\d+ servers?$/).count(), 0, "no count without its preview")
    } finally {
      await close()
    }
  })
})
