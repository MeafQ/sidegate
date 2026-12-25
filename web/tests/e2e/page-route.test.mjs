// A route's page end to end against the fake daemon: its rule rows and their match boxes, a rule's match popover, moves and Exits,
// what an Exit does now, the one Save of the rules, the name renamed apart from it, a refusal pinned to its rule, the search that
// finds words and tests a destination inside the rows, and Delete.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { homeLibrary, manualList, slotView } from "./fake-daemon.mjs"
import { servePage, assertUnder, daemon, highlightOf, hoverCard, nav, open, opened, plusKeeps, requests, saveButton, underPointer, until } from "./page-harness.mjs"

servePage()

const seed = () => daemon.set(homeLibrary())
const card = (page, n) => page.getByRole("listitem", { name: `Rule ${n}`, exact: true })
const cards = (page) => page.getByRole("list", { name: "Rules" }).locator(":scope > li")
/** The press that opens a rule's popover: its box's `+` or `+N` after the chips, or the whole of an empty box. */
const box = (page, n) => card(page, n).locator("[data-part=matches]")
/** The chips a rule's box shows, and its press after them, not the hidden copy it measures them in. */
const chips = (page, n) => card(page, n).locator("[data-slot=chips]")
/* cmdk's input is a combobox, named by its Command's label. The popover is the page's, outside the card. */
const smart = (page, n) => page.getByRole("combobox", { name: `Add to rule ${n}`, exact: true })
/** A row of the popover's one list, by its name. */
const option = (page, name) => opened(page).locator("[cmdk-item]").filter({ hasText: name })
/** The popover's Custom group, the rule's entries of its own. */
const custom = (page) => opened(page).locator("[cmdk-group]").filter({ has: page.locator("[cmdk-group-heading]", { hasText: /^Custom$/ }) })
const entryRow = (page, entry) => opened(page).locator(`[cmdk-item][data-entry='${entry}']`)
const search = (page) => page.getByRole("textbox", { name: "Search rules or domain/IP" })
const puts = () => requests("PUT", "api/routes/home")
const bodyOf = (r) => JSON.parse(r.body)
/** A key, then two frames, so a drag the keys carry has moved before the next. */
const press = async (page, key) => {
  await page.keyboard.press(key)
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
}
const dims = async (locator) => (await locator.getAttribute("class")).split(/\s+/).includes("opacity-45")
const focusedIs = (page, selector) => page.evaluate((s) => document.activeElement?.matches(s) ?? false, selector)
const expectRequired = async (trigger) => {
  assert.equal(await trigger.getAttribute("aria-invalid"), "true")
  assert.equal(await trigger.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby"))?.innerText), "Required")
}

/** How far a press lands on a control from its middle, across and down, as the page hands it out. */
const pressedWithin = async (control) => {
  await control.scrollIntoViewIfNeeded()
  return control.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
    const lands = (dx, dy) => el.contains(document.elementFromPoint(x + dx, y + dy))
    const along = (dx, dy) => { let n = 0; while (n < 60 && lands(dx * (n + 0.5), dy * (n + 0.5))) n += 0.5; return n }
    return { x: along(1, 0) + along(-1, 0), y: along(0, 1) + along(0, -1) }
  })
}

/** The open field of one entry, its popover, and its chip's press. */
const editor = (page) => page.locator("[data-slot=popover-content][data-state=open] [data-slot=chip-editor] input")
const editing = (page) => page.locator("[data-slot=popover-content][data-state=open]").filter({ has: page.locator("[data-slot=chip-editor]") })
const editOf = (page, n, entry) => chips(page, n).getByRole("button", { name: `Edit ${entry}`, exact: true })
const unsaved = (page) => page.getByRole("group", { name: "Unsaved changes" })
const entries = async (page, n) => (await chips(page, n).locator("[data-chip][data-manual]").allInnerTexts()).map((s) => s.trim())
const hasKeys = (locator) => locator.evaluate((el) => el === document.activeElement)

describe("A route's rules", () => {
  for (const touch of [false, true]) test(`a match box's + stays where it is as the first chip lands and the last one goes, ${touch ? "touch" : "mouse"}`, async () => {
    seed()
    const { page, close } = await open("routes/home", { width: touch ? 390 : 1280, touch })
    try {
      const removes = card(page, 1).locator("[data-part=remove-match]")
      await removes.first().waitFor()
      for (let left = await removes.count(); left > 0; left--) await removes.first().click()
      await plusKeeps(card(page, 1).locator("[data-slot=match-box]"), {
        "a chip": async () => {
          await box(page, 1).click()
          await smart(page, 1).fill("first.example")
          await smart(page, 1).press("Enter")
          await page.keyboard.press("Escape")
          await opened(page).waitFor({ state: "detached" })
        },
        "the last one gone": () => removes.first().click(),
      })
    } finally { await close() }
  })

  test("each rule is one row: its number, its matches in a box with the troubled first, its Exit and what it does, and no chevron", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await card(page, 5).waitFor()
      assert.equal(await cards(page).count(), 5)
      await page.getByRole("heading", { name: "Home" }).getByRole("button", { name: "Rename Home" }).waitFor()
      assert.equal(await page.getByRole("heading", { level: 1 }).innerText(), "Route", "top bar names the kind alone, as Source and Group do")
      assert.equal(await page.locator("[data-slot=route-heading]").getByText(/first match wins|\d+ rules?/).count(), 0, "no rule count or priority tagline in the heading")
      assert.doesNotMatch(await chips(page, 2).innerText(), /Timeout/, "a feed's fetch failure belongs to Rulesets, not route chips")
      /* A frozen tag leads on the route, its chip amber with its tone's fault mark and no words; its card and its × say why. */
      const frozen = chips(page, 5).locator("[data-chip]").first()
      assert.match(await frozen.innerText(), /^geosite\.dat:anthropic-beta/, "a frozen tag leads on the route")
      assert.equal(await frozen.getAttribute("data-trouble"), "warn")
      assert.equal(await frozen.locator("svg.lucide-circle-alert").count(), 1, "amber's fault mark")
      assert.equal(await frozen.locator("[data-entity]").count(), 0, "its fault mark stands in its kind's place")
      assert.ok(await page.locator("main [data-chip]:not([data-trouble]) [data-entity]").count() > 0, "a ruleset's chip leads with its kind")
      assert.equal(await frozen.locator(":not(.sr-only)").getByText(/Removed|Not in/).count(), 0, "no trouble words drawn in the chip")
      const remove = frozen.getByRole("button", { name: "Remove geosite.dat:anthropic-beta", exact: true })
      assert.equal(await page.evaluate((id) => document.getElementById(id)?.textContent, await remove.getAttribute("aria-describedby")), "Removed from bundle · using cached snapshot (14 domains)", "its × heard with why")
      await frozen.hover()
      const why = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Removed from bundle" })
      assert.equal((await why.innerText()).trim(), "Removed from bundle · using cached snapshot (14 domains)", "delta-only peek omits untruncated chip label")
      const healthyChip = chips(page, 1).locator("[data-chip]:not([data-manual])").first()
      assert.equal(await healthyChip.locator("[title]").count(), 0, "linked ruleset chip carries no native title doubling Tip")
      await healthyChip.hover()
      const healthyTip = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: /domains|IP range/ })
      await healthyTip.waitFor()
      assert.doesNotMatch(await healthyTip.innerText(), /geosite\.dat:youtube/, "delta-only peek omits untruncated healthy chip label")
      const manualChip = chips(page, 1).locator("[data-chip][data-manual]").first()
      assert.equal(await manualChip.evaluate((el) => getComputedStyle(el).borderTopStyle), "dashed", "manual literal chip uses recessed dashed border (C2)")
      assert.equal(await healthyChip.evaluate((el) => getComputedStyle(el).borderTopStyle), "solid", "linked ruleset chip keeps solid elevated pill (C2)")
      assert.equal(await page.locator("[data-slot=route-heading]").getByText(/Removed from ruleset|rulesets? need attention/).count(), 0, "the heading leaves a ruleset's trouble to its chip")
      assert.equal(await page.locator('a[href$="routes/home"] [data-slot=troubles]').count(), 0, "amber-only route warning keeps sidebar subline calm")
      assert.equal(await page.locator('a[href$="routes/home"] [data-slot=status-dot][data-tone=warn]').count(), 1, "route entity icon carries amber corner status dot on warning")
      assert.equal(await page.locator("[data-part=expand], [data-part=summary-toggle]").count(), 0, "no rule opens or closes")
      assert.equal(await page.getByRole("button", { name: /^(Expand|Collapse) rule/ }).count(), 0)
      assert.equal(await card(page, 4).getByRole("combobox", { name: "Exit of rule 4" }).innerText(), "Direct")
      assert.doesNotMatch(await card(page, 4).innerText(), /—/, "Direct leaves latency blank instead of showing a dash beside remove")
      assert.equal(await card(page, 4).locator("[data-part=remove] svg.lucide-trash-2").count(), 1, "rule remove uses Trash icon")
      assert.equal(await page.getByText(/\/ 64 inline/).count(), 0, "no count of entries")
      await page.getByRole("region", { name: "Everything else" }).getByRole("combobox", { name: /^Everything else exit/ }).waitFor()
      assert.equal(await page.getByRole("group", { name: "Unsaved changes" }).count(), 0, "nothing to save at rest")
    } finally {
      await close()
    }
  })

  test("chip and icon tips centre on the button, Add match's on its + icon, and server cards stay inside the screen", async () => {
    seed()
    for (const [width, locale, remove] of [[360, "en-US", "Remove"], [640, "ru-RU", "Убрать"], [1280, "en-US", "Remove"]]) {
      const { page, close } = await open("routes/home", { width, locale })
      try {
        const rule = page.locator("[data-rule]").first()
        await rule.waitFor()
        await page.evaluate(() => document.fonts.ready)
        for (const part of ["remove-match", "matches", "drag"]) {
          const trigger = rule.locator(`[data-part=${part}]`).first()
          await trigger.hover()
          const tip = page.locator("[role=tooltip]")
          await tip.waitFor()
          if (part === "remove-match") assert.equal(await tip.innerText(), remove)
          const [at, box] = await Promise.all([(part === "matches" ? trigger.locator("svg.lucide-plus") : trigger).boundingBox(), tip.boundingBox()])
          const x = Math.max(16, Math.min(at.x + (at.width - box.width) / 2, width - 16 - box.width))
          assert.ok(Math.abs(box.x - x) <= 1, `${width}px ${part} at ${box.x}, expected ${x}`)
          assert.ok(Math.abs(box.y - at.y - at.height - 4) <= 1, `${width}px ${part} below the button`)
          await page.mouse.move(0, 0)
          await tip.waitFor({ state: "detached" })
        }
        await page.locator("[data-slot=route-segment][data-segment=server]").first().hover()
        const tip = page.locator("[role=tooltip]").filter({ hasText: "Amsterdam" })
        await tip.waitFor()
        const box = await tip.boundingBox()
        assert.ok(box.x >= 16 && box.x + box.width <= width - 16, `${width}px server card at ${box.x} + ${box.width}`)
        assert.ok(await tip.evaluate((el) => el.scrollWidth <= el.clientWidth))
      } finally { await close() }
    }
  })

  test("Everything else's card opens under it, clear of Add rule", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 1280 })
    try {
      const shown = await hoverCard(page, page.locator("section[aria-label='Everything else']").getByRole("button", { name: "Everything else", exact: true }))
      assertUnder(shown, "start", "Everything else")
      const add = await page.getByRole("button", { name: "Add rule", exact: true }).boundingBox()
      assert.ok(add.y + add.height <= shown.box.y, "under Add rule too")
    } finally { await close() }
  })

  test("a small page scroll closes a hover, while a focused fact and an open menu last until their triggers leave the page", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 390, height: 440 })
    try {
      const scroller = page.locator("[data-scroller]")
      const trigger = card(page, 1).locator("[data-slot=route-segment]")
      const tip = page.locator("[role=tooltip]")
      await trigger.hover()
      await tip.waitFor()
      await scroller.evaluate((el) => { el.scrollTop += 2 })
      await tip.waitFor({ state: "detached" })
      await trigger.focus()
      await tip.waitFor()
      await scroller.evaluate((el) => { el.scrollTop += 32 })
      await until(async () => {
        const box = await tip.boundingBox()
        const at = await trigger.boundingBox()
        return Math.abs(box.y - at.y - at.height - 4) <= 1 || Math.abs(at.y - box.y - box.height - 4) <= 1
      }, "focused card follows its trigger")
      const end = () => scroller.evaluate((el) => { el.scrollTop = el.scrollHeight })
      await end()
      await tip.waitFor({ state: "detached" })
      const actions = card(page, 1).locator("[data-part=actions]")
      await actions.click()
      const menu = page.locator("[data-slot=dropdown-menu-content]")
      await menu.waitFor()
      await end()
      await menu.waitFor({ state: "detached" })
      await until(() => page.evaluate(() => getComputedStyle(document.body).pointerEvents !== "none"), "the modal menu releases the page")
      assert.ok(await scroller.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1), "focus did not scroll back")
      assert.equal(await actions.evaluate((el) => el === document.activeElement), true, "detached close restores focus without scrolling instead of dropping to body")
    } finally { await close() }
  })

  test("a tip held shut during a rule drag stays shut after the drop", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 1280 })
    try {
      const grip = card(page, 1).getByRole("button", { name: "Move rule 1", exact: true })
      const box = await grip.boundingBox()
      const cx = box.x + box.width / 2
      const cy = box.y + box.height / 2
      await page.mouse.move(cx, cy)
      await page.mouse.down()
      await page.mouse.move(cx, cy + 40, { steps: 3 })
      await page.mouse.move(cx, cy, { steps: 3 })
      await page.waitForTimeout(350)
      await page.mouse.move(cx + 250, cy + 40, { steps: 3 })
      await page.mouse.up()
      await page.waitForTimeout(150)
      assert.equal(await page.locator("[role=tooltip]").count(), 0, "no phantom Drag to reorder tooltip appears after drop")
    } finally { await close() }
  })

  test("the grip stands over the rule's number on a narrow page and beside it on a wide one, and Everything else's box lines up with the rules' at both", async () => {
    seed()
    for (const [width, touch] of [[390, true], [1280, false]]) {
      const { page, close } = await open("routes/home", { width, touch })
      try {
        await card(page, 1).waitFor()
        const grip = await card(page, 1).locator("[data-part=drag]").boundingBox()
        const n = await card(page, 1).locator("[data-part=n]").boundingBox()
        const middle = (b, axis) => (axis === "x" ? b.x + b.width / 2 : b.y + b.height / 2)
        if (width < 640) {
          assert.ok(n.y >= grip.y + grip.height - 0.5, `${width} px: the number under the grip, ${n.y} and ${grip.y + grip.height}`)
          assert.ok(Math.abs(middle(n, "x") - middle(grip, "x")) <= 1, `${width} px: the number centred under the grip`)
          assert.ok(grip.width <= 32.5, `${width} px: the leading track stays 32px`)
        } else {
          assert.ok(n.x >= grip.x + grip.width - 0.5, `${width} px: the number right of the grip, ${n.x} and ${grip.x + grip.width}`)
          assert.ok(Math.abs(middle(n, "y") - middle(grip, "y")) <= 1, `${width} px: the number level with the grip`)
        }
        const rule = await card(page, 1).locator("[data-slot=match-box]").boundingBox()
        const def = page.getByRole("region", { name: "Everything else" })
        const rest = await def.locator(":scope > div > :nth-child(2)").boundingBox()
        assert.ok(Math.abs(rule.x - rest.x) <= 0.5, `${width} px: Everything else starts where the rules' boxes do, ${rest.x} and ${rule.x}`)
        const visibleArrows = await def.locator("svg.lucide-corner-down-right").evaluateAll((els) => els.filter((el) => {
          const r = el.getBoundingClientRect()
          return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== "none"
        }).length)
        assert.equal(visibleArrows, 1, `${width} px: Everything else renders exactly one visible ↳ icon`)
        if (width < 640) {
          const arrow = await card(page, 1).locator("[data-part=exit-lead]").boundingBox()
          const exit = await card(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).boundingBox()
          assert.ok(Math.abs(middle(arrow, "x") - middle(grip, "x")) <= 1, `${width} px: the ↳ arrow aligns with the grip and number`)
          assert.ok(Math.abs(exit.x - rule.x) <= 0.5, `${width} px: the exit dropdown aligns with the match box, ${exit.x} and ${rule.x}`)
        }
      } finally {
        await close()
      }
    }
  })

  test("on a phone a box displays every chip with a full-height + on the right, no +N overflow button, and a tap on its + edits its matches", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 390, touch: true })
    try {
      await card(page, 1).waitFor()
      const line = await chips(page, 1).evaluate((el) => el.firstElementChild.getBoundingClientRect().height)
      assert.equal(line, 36, "a chip is 36px tall under a finger")
      const matchBox = await card(page, 1).locator("[data-slot=match-box]").boundingBox()
      const plus = await box(page, 1).boundingBox()
      const chipBox = await chips(page, 1).boundingBox()
      assert.ok(plus.x >= chipBox.x + chipBox.width - 1, "+ sits on the right edge of the match box")
      assert.ok(plus.height >= matchBox.height - 3, `+ stretches to the box's full height (${plus.height} vs ${matchBox.height})`)
      for (const [what, target] of [["a chip's ×", chips(page, 1).locator("[data-part=remove-match]")], ["the grip", card(page, 1).locator("[data-part=drag]")]]) {
        for (let i = 0; i < await target.count(); i++) {
          const reach = await pressedWithin(target.nth(i))
          assert.ok(reach.x >= 43 && reach.y >= 43, `${what} ${i + 1} takes 44px each way: ${JSON.stringify(reach)}`)
        }
      }
      await card(page, 1).getByRole("button", { name: "More for rule 1" }).click()
      await page.getByRole("menuitem", { name: "Move up" }).waitFor()
      assert.deepEqual(await page.getByRole("menuitem").allTextContents(), ["Move up", "Move down", "Remove"])
      await page.keyboard.press("Escape")
      await box(page, 1).tap()
      const input = smart(page, 1)
      await input.waitFor()
      await input.fill("a.example\nb.example\nc.example\nd.example\ne.example")
      await input.press("Enter")
      await page.keyboard.press("Escape")
      await until(async () => (await chips(page, 1).locator("[data-chip]").count()) === 10, "every added chip shows")
      assert.equal(await chips(page, 1).locator("[data-slot=more]").count(), 0, "no +N overflow button")
      const tallBox = await card(page, 1).locator("[data-slot=match-box]").boundingBox()
      const tallPlus = await box(page, 1).boundingBox()
      assert.ok(tallPlus.height >= tallBox.height - 3 && tallPlus.height > 100, `+ grows with the full multi-line box: ${tallPlus.height}px`)
    } finally {
      await close()
    }
  })

  test("a group's Exit shows its first choice's flag beside its ping, a server's its ping, before any client carries the route", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      const pool = card(page, 1).locator("[data-slot=route-segment][data-segment=pool]")
      await pool.waitFor()
      await pool.getByRole("img").waitFor()
      assert.match(await pool.innerText(), /\d+ \/ \d+ ms/, "the flag beside the ping")
      const single = card(page, 2).locator("[data-slot=route-segment][data-segment=server]")
      assert.match(await single.innerText(), /\d+ \/ \d+ ms/)
      const { width, scroll } = await pool.evaluate((el) => ({ width: el.getBoundingClientRect().width, scroll: el.scrollWidth }))
      assert.ok(scroll <= Math.ceil(width), "the ping is never cut")
    } finally {
      await close()
    }
  })

  test("a chip's × takes it out on the row, opening nothing, and the keys go to the × in its place, else the one before, else the box", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 1280 })
    try {
      await card(page, 1).waitFor()
      const x = chips(page, 1).getByRole("button", { name: "Remove custom.com", exact: true })
      const chipBox = await chips(page, 1).locator("[data-chip]", { hasText: "custom.com" }).boundingBox()
      const size = await x.boundingBox()
      assert.ok(size.y - chipBox.y >= 2.5 && chipBox.y + chipBox.height - (size.y + size.height) >= 2.5 && chipBox.x + chipBox.width - (size.x + size.width) >= 2.5,
        `a chip's × sits cleanly inside its borders: chip=${JSON.stringify(chipBox)} x=${JSON.stringify(size)}`)
      await x.click()
      await until(async () => !(await chips(page, 1).innerText()).includes("custom.com"), "the entry gone")
      assert.equal(await opened(page).count(), 0, "a × opens nothing")
      assert.equal(await focusedIs(page, "[data-part=remove-match]"), true, "the × in its place takes the keys")
      await page.getByRole("group", { name: "Unsaved changes" }).waitFor()
      for (let left = 4; left > 0; left--) {
        await page.keyboard.press("Enter")
        await until(async () => (await chips(page, 1).locator("[data-chip]").count()) === left - 1, `${left - 1} chips left`)
      }
      assert.equal(await focusedIs(page, "[data-part=matches]"), true, "the last gone, the box's press takes the keys")
      assert.match(await box(page, 1).innerText(), /Add domains, IPs, or rulesets…/)
      assert.equal(await card(page, 1).getByRole("button", { name: "Add domains, IPs, or rulesets… Rule 1", exact: true }).count(), 1)
      await page.getByRole("button", { name: "Remove geosite.dat:category-ads-all", exact: true }).first().press("Enter")
      await until(() => focusedIs(page, "[data-part=remove-match]"), "focus moves to another match")
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.equal(await page.locator("[role=tooltip]").filter({ hasText: /^Remove$/ }).count(), 0, "automatic focus doesn't open a tip for another match")
    } finally {
      await close()
    }
  })

  test("the box's + opens one list, no strip of the rule's above it: its rulesets, tags and profiles ticked, its entries under Custom", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await box(page, 1).click()
      await smart(page, 1).waitFor()
      assert.equal(await focusedIs(page, "[cmdk-input]"), true, "the popover opens on its search")
      assert.equal(await opened(page).locator("[data-slot=in-rule]").count(), 0, "no strip of the rule's")
      assert.equal(await opened(page).getByText("In this rule", { exact: true }).count(), 0)
      assert.equal(await opened(page).locator("[cmdk-item][data-current]").count(), 5, "three refs and two entries of its own, each ticked once")
      assert.equal(await custom(page).locator("[cmdk-item]").count(), 2)
      assert.match(await entryRow(page, "203.0.113.0/24").innerText(), /IP range/)
      for (const name of ["geosite.dat:youtube", "Work"]) assert.equal(await option(page, name).first().getAttribute("data-current"), "true", `${name} ticked`)
      await entryRow(page, "custom.com").click()
      await until(async () => (await entryRow(page, "custom.com").count()) === 0, "the entry ticked out")
      await entryRow(page, "203.0.113.0/24").click()
      await until(async () => (await custom(page).count()) === 0, "no entries of its own, no Custom")
      await option(page, "geosite.dat:youtube").first().click()
      await until(async () => (await option(page, "geosite.dat:youtube").first().getAttribute("data-current")) === null, "the tag ticked out, still offered")
      await page.getByRole("group", { name: "Unsaved changes" }).waitFor()
      await page.keyboard.press("Escape")
      await until(async () => (await opened(page).count()) === 0, "the popover shut")
      assert.doesNotMatch(await chips(page, 1).innerText(), /custom\.com|youtube/)
    } finally {
      await close()
    }
  })
})

describe("A rule's match popover", () => {
  test("a typed domain is added on Enter, a private range is refused under the search, and nothing counts the entries", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await box(page, 3).click()
      const input = smart(page, 3)
      await input.fill("netflix.com")
      await opened(page).getByText("Domain · this rule only").waitFor()
      await input.press("Enter")
      await entryRow(page, "netflix.com").waitFor()
      assert.equal(await input.inputValue(), "", "the search empties for the next")
      await input.fill("10.0.0.0/8")
      await opened(page).getByText("Private IP range").first().waitFor()
      await input.press("Enter")
      await opened(page).getByRole("alert").filter({ hasText: "Private IP range" }).waitFor()
      assert.equal(await page.getByText(/\/ 64 inline/).count(), 0)
      await page.getByRole("group", { name: "Unsaved changes" }).waitFor()
      await page.keyboard.press("Escape")
      assert.match(await chips(page, 3).innerText(), /netflix\.com/)
    } finally {
      await close()
    }
  })

  test("a paste keeps comma rules, drops canonical duplicates and refuses oversized entries before Save", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await box(page, 2).click()
      const paste = (text) => smart(page, 2).evaluate((el, value) => {
        const data = new DataTransfer()
        data.setData("text", value)
        el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
      }, text)
      await paste(Array.from({ length: 64 }, (_, i) => String(i).padStart(52, "x") + ".example").join("\n"))
      await opened(page).getByRole("alert").filter({ hasText: /At most 4 KiB/ }).waitFor()
      assert.equal((await smart(page, 2).inputValue()).split(", ").length, 64, "the entire rejected paste stays editable")
      assert.equal(await custom(page).count(), 0)
      await paste("one.example\ntwo.example, 198.51.100.7\nDOMAIN,one.example,Proxy\nDOMAIN-SUFFIX,two.example\nIP-CIDR,203.0.113.7/24,no-resolve\n203.0.113.0/24")
      const entries = ["one.example", "two.example", "198.51.100.7", "DOMAIN,one.example,Proxy", "IP-CIDR,203.0.113.7/24,no-resolve"]
      for (const entry of entries) await entryRow(page, entry).waitFor()
      await paste("full:one.example *.two.example domain:lan")
      await entryRow(page, "lan").waitFor()
      assert.equal(await custom(page).locator("[data-entry]").count(), entries.length + 1)
      assert.equal(await smart(page, 2).inputValue(), "")
      await paste("HOST,three.example")
      await entryRow(page, "HOST,three.example").waitFor()
    } finally {
      await close()
    }
  })

  test("a bundle's tag is ticked in, ticked out again, and one another rule holds can be moved in the draft with Undo", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await box(page, 3).click()
      const input = smart(page, 3)
      const menu = opened(page)
      await input.fill("youtube")
      const taken = menu.locator("[cmdk-item]").filter({ hasText: "geosite.dat:youtube" })
      await taken.waitFor()
      assert.notEqual(await taken.getAttribute("aria-disabled"), "true", "used tag stays movable in the draft")
      await taken.getByText("In rule 1").waitFor()
      const beforeRowH = await taken.evaluate((el) => el.offsetHeight)
      await taken.click()
      await taken.getByText("Move from rule 1?").waitFor()
      const afterRowH = await taken.evaluate((el) => el.offsetHeight)
      assert.equal(afterRowH, beforeRowH, `arming Move confirmation must not shift row height (${beforeRowH} -> ${afterRowH})`)
      await taken.getByRole("button", { name: "Cancel", exact: true }).click()
      assert.equal((await chips(page, 3).innerText()).includes("youtube"), false, "Cancel leaves tag in rule 1")
      assert.equal((await chips(page, 1).innerText()).includes("youtube"), true, "Cancel keeps tag in rule 1")
      await taken.click()
      await taken.getByRole("button", { name: "Move", exact: true }).click()
      await until(async () => (await chips(page, 3).innerText()).includes("youtube"), "moved into rule 3")
      assert.equal((await chips(page, 1).innerText()).includes("youtube"), false, "removed from rule 1")
      assert.doesNotMatch(await card(page, 1).innerText(), /After save/, "moving matches keeps rule 1's live latency")
      assert.doesNotMatch(await card(page, 3).innerText(), /After save/, "moving matches keeps rule 3's live latency")
      assert.equal(await page.locator("[data-sonner-toast]").count(), 0, "inline confirmation needs no Undo toast")
      await input.fill("netflix")
      const row = menu.locator("[cmdk-item]").filter({ hasText: "geosite.dat:netflix" })
      await row.click()
      await until(async () => (await row.getAttribute("data-current")) === "true", "ticked in")
      assert.equal(await opened(page).count(), 1, "the popover stays open for the next")
      await input.fill("netflix")
      assert.equal(await row.getAttribute("data-current"), "true", "a tag in the rule is ticked")
      await row.click()
      await until(async () => !(await chips(page, 3).innerText()).includes("netflix"), "ticked out again")
      await input.fill("netflix")
      assert.equal(await row.getAttribute("data-current"), null, "offered again, unticked")
    } finally {
      await close()
    }
  })

  test("a tag its bundle removed stays ticked while the rule holds it, and once ticked out is offered no more", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await box(page, 5).click()
      const input = smart(page, 5)
      const row = opened(page).locator("[cmdk-item]").filter({ hasText: "geosite.dat:anthropic-beta" })
      await row.waitFor()
      assert.equal(await row.getAttribute("data-current"), "true", "the rule's own, ticked")
      await row.click()
      await until(async () => !(await chips(page, 5).innerText()).includes("anthropic-beta"), "ticked out")
      await input.fill("")
      await opened(page).locator("[cmdk-item]").filter({ hasText: "geosite.dat:youtube" }).waitFor()
      assert.equal(await row.count(), 0, "not offered again with no search")
      await input.fill("anthropic")
      await opened(page).locator("[cmdk-item]").first().waitFor()
      assert.equal(await row.count(), 0, "nor when its name is typed")
    } finally {
      await close()
    }
  })

  test("a list is ticked from Rulesets, and moving a list from another rule arms inline confirm first", async () => {
    const lib = homeLibrary()
    lib.lists.set("misc", manualList("misc", "Misc", "misc.example\n"))
    const home = lib.routes.get("home")
    lib.routes.set("home", { ...home, rules: home.rules.map((r, i) => (i === 2 ? { ...r, inline: [], refs: [{ source: "streaming", slice: "" }] } : r)) })
    daemon.set(lib)
    const { page, close } = await open("routes/home")
    try {
      await box(page, 5).click()
      const input = smart(page, 5)
      const menu = opened(page)
      await menu.locator("[cmdk-group-heading]").filter({ hasText: "Rulesets" }).waitFor()
      await input.fill("strea")
      const streaming = menu.locator("[cmdk-item]").filter({ hasText: "Streaming" })
      assert.notEqual(await streaming.getAttribute("aria-disabled"), "true", "used ruleset is interactive")
      await streaming.click()
      await streaming.getByText("Move from rule 3?").waitFor()
      await streaming.getByRole("button", { name: "Move", exact: true }).waitFor()
      assert.equal((await chips(page, 5).innerText()).includes("Streaming"), false, "first click arms confirm without moving yet")
      await streaming.getByRole("button", { name: "Move", exact: true }).click()
      await until(async () => (await chips(page, 5).innerText()).includes("Streaming"), "confirm button completes move")
      await input.fill("misc")
      assert.equal(await menu.locator("[cmdk-item][data-value=add]").count(), 0, "a word that names a list is a search, not an entry to add")
      await menu.locator("[cmdk-item]").filter({ hasText: "Misc" }).click()
      await until(async () => (await option(page, "Misc").getAttribute("data-current")) === "true", "ticked in")
    } finally {
      await close()
    }
  })
})

describe("A rule's matches on a small screen, by ear, and unread", () => {
  /** What of the rows' words is out of sight: cut, or past the row or the list. */
  const hidden = (menu) => menu.locator("[data-slot=command-list]").evaluate((list) => {
    const frame = list.getBoundingClientRect()
    return [...list.querySelectorAll("[cmdk-item]")].flatMap((row) => {
      const box = row.getBoundingClientRect()
      return [...row.querySelectorAll("span, button:not([role=checkbox])")].filter((el) => el.children.length === 0 && el.textContent !== "").filter((el) => {
        const r = el.getBoundingClientRect()
        return r.width === 0 || el.scrollWidth > el.clientWidth + 1 || r.left < box.left || r.right > box.right + 0.5 || r.right > frame.right + 0.5
      }).map((el) => el.textContent)
    })
  })

  test("on a phone every row shows its whole name, and a move its question and both its buttons", async () => {
    seed()
    for (const [locale, asks, buttons] of [["en-US", "Move from rule 1?", ["Cancel", "Move"]], ["ru-RU", "Перенести из правила 1?", ["Отмена", "Перенести"]]]) for (const width of [320, 360, 390]) {
      const at = `${width} px, ${locale}`
      const { page, close } = await open("routes/home", { width, touch: true, locale })
      try {
        await page.locator("[data-part=matches]").nth(2).tap()
        const menu = opened(page)
        const taken = menu.locator("[cmdk-item]").filter({ hasText: "geosite.dat:youtube" })
        await taken.waitFor()
        assert.deepEqual(await hidden(menu), [], `${at}: every row whole`)
        await taken.tap()
        await taken.getByText(asks).waitFor()
        assert.deepEqual(await hidden(menu), [], `${at}: every row whole while one asks`)
        assert.deepEqual(await taken.getByRole("button").allInnerTexts(), buttons)
        const [row, list] = await Promise.all([taken.boundingBox(), menu.locator("[data-slot=command-list]").boundingBox()])
        assert.ok(row.y >= list.y - 0.5 && row.y + row.height <= list.y + list.height + 0.5, `${at}: the row that asks is in sight whole`)
        await taken.getByRole("button", { name: buttons[1], exact: true }).tap()
        await until(async () => (await page.locator("[data-slot=chips]").nth(2).innerText()).includes("youtube"), `${at}: moved`)
      } finally {
        await close()
      }
    }
  })

  test("the search names the ruleset the arrows are on", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await box(page, 3).click()
      const menu = opened(page)
      await menu.locator("[cmdk-item]").first().waitFor()
      const heard = []
      for (let i = 0; i < 5; i++) {
        await page.keyboard.press("ArrowDown")
        const { drawn, named } = await highlightOf(menu)
        assert.deepEqual([named], drawn, "the row it names is the one it lights")
        heard.push(named)
      }
      assert.equal(new Set(heard).size, 5, "each row in turn")
    } finally {
      await close()
    }
  })

  test("while a bundle's tags are unread a word isn't refused, and its failed read stands with Retry", async () => {
    daemon.set({ ...homeLibrary(), readFails: { "api/lists/geosite/catalog": Infinity } })
    const { page, close } = await open("routes/home")
    try {
      await box(page, 3).click()
      const menu = opened(page)
      const failed = menu.getByRole("group", { name: "geosite.dat", exact: true })
      await failed.getByText("geosite.dat: HTTP 502").waitFor()
      const input = smart(page, 3)
      await input.fill("netflix")
      await input.press("Enter")
      assert.equal(await menu.getByText("Not a domain or IPv4 range").count(), 0, "a tag may still have the name")
      assert.equal(await menu.locator("[data-value=add]").count(), 0)
      await input.fill("netflix.com")
      await menu.getByText("Domain · this rule only").waitFor()
      await input.fill("netflix")
      daemon.set({ readFails: {} })
      await failed.getByRole("button", { name: "Retry" }).click()
      await menu.locator("[cmdk-item]").filter({ hasText: "geosite.dat:netflix" }).waitFor()
      assert.equal(await failed.count(), 0)
      await input.fill("nothing-by-this-name")
      await menu.locator("[data-value=add]").getByText("Not a domain or IPv4 range").waitFor()
    } finally {
      await close()
    }
  })

  test("a search that meets more tags than the menu lists says how many it leaves out", async () => {
    const lib = homeLibrary()
    const bundle = lib.lists.get("geosite")
    lib.lists.set("geosite", { ...bundle, catalog: Array.from({ length: 1340 }, (_, i) => ({ ...bundle.catalog[2], name: `site-${i}` })) })
    daemon.set(lib)
    const { page, close } = await open("routes/home")
    try {
      await box(page, 3).click()
      const menu = opened(page)
      await smart(page, 3).fill("site-")
      await menu.getByText("Showing 40 of 1,340 · search to narrow").waitFor()
      assert.equal(await menu.locator("[cmdk-item]").filter({ hasText: "geosite.dat:site-" }).count(), 40)
      await smart(page, 3).fill("site-133")
      await until(async () => (await menu.locator("[cmdk-item]").filter({ hasText: "geosite.dat:site-" }).count()) === 11, "the tags that match")
      assert.equal(await menu.getByText(/Showing/).count(), 0)
    } finally {
      await close()
    }
  })

  test("a rule's grip says how it moves in the page's language", async () => {
    seed()
    const { page, close } = await open("routes/home", { locale: "ru-RU" })
    try {
      const grip = page.locator("[data-part=drag]").first()
      await grip.waitFor()
      assert.equal(await grip.getAttribute("aria-roledescription"), "сортируемый элемент")
      assert.match(await grip.evaluate((el) => document.getElementById(el.getAttribute("aria-describedby")).textContent), /^Нажмите пробел/)
    } finally {
      await close()
    }
  })
})

describe("Saving a route", () => {
  test("route edits and deletion fixes warn about unread VPN Clients and skip disabled ones", async () => {
    const lib = homeLibrary()
    const client = (id, name, known) => {
      const slot = slotView(id, 1, { name, exit: { kind: "route", route: "home" } }, lib.routes)
      return [id, { ...slot, unifi: { ...slot.unifi, known, client: known ? "disabled" : "none" } }]
    }
    daemon.set({ ...lib, slots: new Map([client("tv", "Apple TV", false), client("pc", "Desktop", true)]) })
    const { page, close } = await open("routes/home")
    try {
      await card(page, 5).getByRole("button", { name: "Remove rule 5" }).click()
      await page.getByText("Saving may reconnect Apple TV", { exact: true }).waitFor()
      await page.getByRole("button", { name: "Discard", exact: true }).click()
      await page.goto(daemon.url + "rulesets")
      await page.getByRole("button", { name: "Delete Work tools" }).click()
      const impact = page.getByRole("alertdialog").getByRole("region", { name: "Used by" })
      assert.match(await impact.innerText(), /Each change saves immediately and interrupts Apple TV\./)
    } finally { await close() }
  })

  test("a stored route saves with its last rule gone, and everything goes where Everything else does", async () => {
    const lib = homeLibrary()
    lib.routes.set("home", { ...lib.routes.get("home"), rules: lib.routes.get("home").rules.slice(0, 1) })
    daemon.set(lib)
    const { page, close } = await open("routes/home")
    try {
      const grip = await underPointer(page, card(page, 1).getByRole("button", { name: "Move rule 1", exact: true }))
      assert.equal(grip.hovered, grip.rest, "a lone rule's grip, which moves nothing, is the same under the pointer")
      await card(page, 1).getByRole("button", { name: "Remove rule 1", exact: true }).click()
      await until(async () => (await cards(page).count()) === 0, "no rule left")
      await saveButton(page).click()
      await until(() => puts().length === 1 && puts()[0].status === 200, "the route saved")
      assert.deepEqual(bodyOf(puts()[0]).rules, [])
      await until(async () => (await page.getByRole("group", { name: "Unsaved changes" }).count()) === 0, "the bar gone once saved")
    } finally {
      await close()
    }
  })

  test("a reorder, an Exit and an entry are one draft, sent as one PUT of the whole route over its revision", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await card(page, 2).waitFor()
      await card(page, 2).getByRole("button", { name: "Move rule 2", exact: true }).focus()
      await press(page, "Space")
      await press(page, "ArrowUp")
      await press(page, "Space")
      await until(async () => (await chips(page, 2).innerText()).includes("geosite.dat:youtube"), "rule 2 moved up")
      await card(page, 3).getByRole("combobox", { name: "Exit of rule 3" }).click()
      await opened(page).getByRole("option", { name: /^Direct/ }).click()
      await box(page, 3).click()
      await smart(page, 3).fill("example.org")
      await smart(page, 3).press("Enter")
      await entryRow(page, "example.org").waitFor()
      await page.keyboard.press("Escape")
      await saveButton(page).click()
      await until(() => puts().length === 1 && puts()[0].status === 200, "the route saved")
      const [put] = puts()
      assert.equal(put.ifMatch, "\"4\"", "over the revision the draft was made on")
      const body = bodyOf(put)
      assert.equal(body.name, "Home")
      assert.deepEqual(body.rules.map((r) => r.id), ["h2", "h1", "h3", "h4", "h5"])
      assert.deepEqual(body.rules[2].exit, { kind: "direct" })
      assert.deepEqual(body.rules[2].inline, ["domain:googlevideo.com", "example.org"])
      assert.deepEqual(body.default, { kind: "direct" })
      await until(async () => (await page.getByRole("group", { name: "Unsaved changes" }).count()) === 0, "the bar gone once saved")
      assert.equal(puts().length, 1, "one write")
    } finally {
      await close()
    }
  })

  test("a rule leads with its grip and its number apart, Add rule spans the rules with no count at rest, and a drag stays among the rules", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 1280 })
    try {
      await card(page, 5).waitFor()
      const grip = card(page, 1).getByRole("button", { name: "Move rule 1", exact: true })
      assert.equal((await grip.innerText()).trim(), "", "the grip holds no number")
      const [g, b] = [await grip.boundingBox(), await card(page, 1).locator("[data-slot=match-box]").boundingBox()]
      assert.ok(g.x + g.width <= b.x, "the grip and the match box press in boxes of their own")
      const matchBox = card(page, 1).locator("[data-slot=match-box]")
      assert.equal(await matchBox.evaluate((el) => el.tagName), "DIV", "the box itself is no press")
      assert.equal(await matchBox.locator("[data-part=matches] button, [data-part=remove-match] button").count(), 0, "no press inside another")
      const rules = await page.getByRole("list", { name: "Rules" }).boundingBox()
      const add = page.getByRole("button", { name: "Add rule", exact: true })
      assert.equal(Math.round((await add.boundingBox()).width), Math.round(rules.width), "Add rule spans the rules")
      assert.equal(await page.getByText(/of 32/).count(), 0, "no count at rest")
      assert.equal(await page.getByRole("button", { name: "Apply profile" }).count(), 0, "profiles start a route, never join one")
      const last = await card(page, 5).boundingBox()
      await card(page, 5).getByRole("button", { name: "Move rule 5", exact: true }).hover()
      await page.mouse.down()
      for (const dy of [10, 200, 600]) await page.mouse.move(last.x + 20 + dy, last.y + last.height / 2 + dy, { steps: 4 })
      /* Held, the rule lifts on a neutral edge and shadow, its grip lit, and the others stay as they are. */
      await until(async () => (await card(page, 5).getAttribute("data-dragging")) !== null, "the held rule marked")
      assert.doesNotMatch(await card(page, 5).getAttribute("class"), /ring-brand|border-brand/)
      assert.match(await card(page, 5).getAttribute("class"), /shadow-md/)
      assert.match(await card(page, 5).getByRole("button", { name: "Move rule 5", exact: true }).getAttribute("class"), /bg-muted text-foreground/)
      assert.equal(await card(page, 1).getAttribute("data-dragging"), null)
      assert.equal(await card(page, 1).evaluate((el) => getComputedStyle(el).opacity), "1", "the rest at full strength while it is held")
      await until(async () => {
        const at = await card(page, 5).boundingBox()
        return Math.round(at.y + at.height) <= Math.round(rules.y + rules.height) && Math.round(at.x) === Math.round(last.x)
      }, "dragged down past the rules, the rule stops at the last place, never sideways")
      await page.mouse.move(last.x + 20, rules.y - 600, { steps: 8 })
      await until(async () => Math.round((await card(page, 5).boundingBox()).y) >= Math.round(rules.y), "dragged up past the rules, it stops at the first place")
      await page.mouse.up()
      await until(async () => (await chips(page, 1).innerText()).includes("anthropic-beta"), "dropped first")
      assert.equal(await page.locator("[data-dragging]").count(), 0, "dropped, nothing held")
      assert.equal(await card(page, 2).evaluate((el) => getComputedStyle(el).opacity), "1", "and nothing quiet")
    } finally {
      await close()
    }
  })

  test("a press on a rule's grip lifts it at once, with no move, and a drag below the next rule saves that order, read back after a reload", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 1280 })
    try {
      await card(page, 5).waitFor()
      const first = (await chips(page, 1).innerText()).trim()
      const second = (await chips(page, 2).innerText()).trim()
      await card(page, 1).getByRole("button", { name: "Move rule 1", exact: true }).hover()
      await page.mouse.down()
      await until(async () => (await card(page, 1).getAttribute("data-dragging")) !== null, "lifted on the press alone")
      assert.equal(await card(page, 2).evaluate((el) => getComputedStyle(el).opacity), "1", "its neighbour at full strength")
      const below = await card(page, 2).boundingBox()
      const grip = await card(page, 1).getByRole("button", { name: "Move rule 1", exact: true }).boundingBox()
      await page.mouse.move(grip.x + grip.width / 2, below.y + below.height + 4, { steps: 8 })
      await page.mouse.up()
      await until(async () => (await chips(page, 1).innerText()).trim() === second, "rule 2 now first")
      assert.equal((await chips(page, 2).innerText()).trim(), first)
      /* A drop swallows the next click for 50 ms, as a hand never presses Save that soon. */
      await page.waitForTimeout(100)
      await saveButton(page).click()
      await until(() => puts().length === 1, "saved")
      await page.getByRole("group", { name: "Unsaved changes" }).waitFor({ state: "detached" })
      await page.reload()
      await card(page, 5).waitFor()
      assert.deepEqual([(await chips(page, 1).innerText()).trim(), (await chips(page, 2).innerText()).trim()], [second, first], "the order read back")
    } finally {
      await close()
    }
  })

  test("on a phone a touch on the page scrolls and lifts no rule, and a rule's More moves it down, saved and read back after a reload", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 390, height: 844, touch: true })
    try {
      await card(page, 5).waitFor()
      const first = (await chips(page, 1).innerText()).trim()
      const second = (await chips(page, 2).innerText()).trim()
      const at = await card(page, 2).locator("[data-slot=match-box]").boundingBox()
      await page.touchscreen.tap(at.x + at.width / 2, at.y + 4)
      assert.equal(await page.locator("[data-dragging]").count(), 0, "a touch on a rule lifts nothing")
      await card(page, 1).getByRole("button", { name: "More for rule 1" }).click()
      await page.getByRole("menuitem", { name: "Move down" }).click()
      await until(async () => (await chips(page, 1).innerText()).trim() === second, "rule 2 now first")
      await saveButton(page).click()
      await until(() => puts().length === 1, "saved")
      await page.getByRole("group", { name: "Unsaved changes" }).waitFor({ state: "detached" })
      await page.reload()
      await card(page, 5).waitFor()
      assert.deepEqual([(await chips(page, 1).innerText()).trim(), (await chips(page, 2).innerText()).trim()], [second, first], "the order read back")
    } finally {
      await close()
    }
  })

  for (const engine of ["chromium", "webkit"]) {
    test(`dragging a tall rule past a short last rule to the bottom keeps scrollTop steady and drops at the last slot in ${engine}`, async () => {
      seed()
      const { page, close } = await open("routes/home", { width: 1000, height: 550, engine })
      try {
        await card(page, 5).waitFor()
        for (let i = 0; i < 4; i++) {
          await page.locator("[data-add-rule]").click()
          await page.keyboard.press("Escape")
        }
        await card(page, 9).waitFor()
        await page.locator("[data-slot=popover-content]").waitFor({ state: "detached" })
        const grip = card(page, 1).getByRole("button", { name: "Move rule 1", exact: true })
        await grip.scrollIntoViewIfNeeded()
        await page.evaluate(() => { document.activeElement?.blur?.(); document.querySelector("[data-scroller]").scrollTop = 0 })
        const b = await grip.boundingBox()
        await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
        await page.mouse.down()
        await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 + 12, { steps: 3 })
        for (let y = b.y + 60; y <= 650; y += 50) {
          await page.mouse.move(b.x + b.width / 2, y, { steps: 2 })
          await page.waitForTimeout(80)
        }
        await page.waitForTimeout(250)
        const stBefore = await page.evaluate(() => Math.round(document.querySelector("[data-scroller]").scrollTop))
        assert.ok(stBefore > 100, `${engine}: dragged down scrolled the list (${stBefore})`)
        const past = await page.locator("[data-dragging]").evaluate((el) => el.getBoundingClientRect().bottom - el.parentElement.getBoundingClientRect().bottom)
        assert.ok(Math.abs(past) <= 1, `${engine}: held past the last rule it stands on the list's end (${past} px off)`)
        await page.mouse.up()
        await until(async () => (await chips(page, 9).innerText()).includes("geosite.dat:youtube"), `${engine}: tall rule 1 dropped at the very bottom (rule 9)`)
        await page.waitForTimeout(100)
        const stAfter = await page.evaluate(() => Math.round(document.querySelector("[data-scroller]").scrollTop))
        assert.ok(Math.abs(stAfter - stBefore) <= 2, `${engine}: scrollTop stayed steady on drop (${stBefore} -> ${stAfter})`)
      } finally {
        await close()
      }
    })
  }

  test("a link pressed while a route's Save is out opens its page, and the Save still lands; before it the press asks about the draft", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      let answer
      const held = new Promise((done) => { answer = done })
      let out = false
      await page.route("**/api/routes/home", async (route) => { out = true; await held; await route.continue() })
      await card(page, 3).getByRole("combobox", { name: "Exit of rule 3" }).click()
      await opened(page).getByRole("option", { name: /^Direct/ }).click()
      await unsaved(page).waitFor()
      const events = nav(page).getByRole("link", { name: "Events" })
      const ask = page.getByRole("alertdialog")
      await events.click()
      await ask.waitFor()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.match(page.url(), /\/routes\/home$/, "the draft kept its page")
      await saveButton(page).click()
      await until(() => out, "the Save is out")
      await events.click()
      await until(() => page.url().endsWith("/events"), "the pressed page opens")
      assert.equal(await ask.count(), 0, "nothing is left to ask about")
      answer()
      await until(() => puts().length === 1 && puts()[0].status === 200, "the Save landed")
      await page.goBack()
      await until(async () => (await card(page, 3).getByRole("combobox", { name: "Exit of rule 3" }).innerText()) === "Direct", "the route as saved")
      /* The daemon logs its answer before the page hears it. */
      await unsaved(page).waitFor({ state: "detached" })
    } finally {
      await close()
    }
  })

  test("a stored route's name renames at once, apart from the rules' draft, which saves after it over the new revision", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await card(page, 3).getByRole("combobox", { name: "Exit of rule 3" }).click()
      await opened(page).getByRole("option", { name: /^Direct/ }).click()
      await page.getByRole("group", { name: "Unsaved changes" }).waitFor()
      await page.getByRole("button", { name: "Rename Home" }).click()
      const field = page.getByRole("textbox", { name: "Name of Home" })
      assert.equal(await field.getAttribute("maxlength"), "48", "route names are capped at 48 characters")
      await page.getByRole("button", { name: "Save name" }).waitFor()
      await page.getByRole("button", { name: "Cancel" }).waitFor()
      await field.fill("House")
      await field.press("Enter")
      await until(() => puts().length === 1 && puts()[0].status === 200, "renamed")
      const renamed = bodyOf(puts()[0])
      assert.equal(renamed.name, "House")
      assert.deepEqual(renamed.rules[2].exit, { kind: "server", server: "l-fra" }, "the rename carries none of the draft")
      assert.equal(puts()[0].ifMatch, "\"4\"")
      await page.getByRole("button", { name: "Rename House" }).waitFor()
      assert.equal(await card(page, 3).getByRole("combobox", { name: "Exit of rule 3" }).innerText(), "Direct", "the draft kept")
      await saveButton(page).click()
      await until(() => puts().length === 2 && puts()[1].status === 200, "the rules saved")
      assert.equal(puts()[1].ifMatch, "\"5\"", "over the rename's revision, no conflict")
      const saved = bodyOf(puts()[1])
      assert.equal(saved.name, "House")
      assert.deepEqual(saved.rules[2].exit, { kind: "direct" })
      await page.getByRole("button", { name: "Rename House" }).click()
      await page.getByRole("textbox", { name: "Name of House" }).fill("work")
      await page.getByText("In use", { exact: true }).waitFor()
      await page.keyboard.press("Escape")
      await page.getByRole("button", { name: "Rename House" }).waitFor()
      assert.equal(puts().length, 2, "a refused name sends nothing")
    } finally {
      await close()
    }
  })

  test("a refusal the daemon pins to a rule's entry opens that rule's matches and says it on the entry, the draft kept", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await page.route("**/api/routes/home", (route) => route.fulfill({
        status: 422, headers: { "Content-Type": "application/json", "Sidegate-Revision": "41" },
        body: JSON.stringify({ kind: "validation", reason: "badRuleEntry", message: "\"10.0.0.1\" is no domain or public IPv4 range.", ruleIndex: 3, entryIndex: 1, entry: "192.0.2.0/24", fault: "private" }),
      }))
      await card(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).click()
      await opened(page).getByRole("option", { name: /^Direct/ }).click()
      await saveButton(page).click()
      const entry = entryRow(page, "192.0.2.0/24")
      await entry.waitFor()
      assert.match(await entry.innerText(), /Private IP range/)
      await card(page, 4).locator("[data-slot=rule-refusal]").filter({ hasText: "Private IP range" }).waitFor()
      await page.getByRole("group", { name: "Unsaved changes" }).waitFor()
    } finally {
      await close()
    }
  })

  test("a new route's name joins Create, its rule needs a match and an Exit, and it opens on its own address once made", async () => {
    seed()
    const { page, close } = await open("route/new")
    try {
      const create = page.getByRole("group", { name: "New route" }).getByRole("button", { name: "Create" })
      await create.waitFor()
      const name = page.getByRole("textbox", { name: "Name of New route" })
      await name.waitFor()
      assert.equal(await name.evaluate((el) => el === document.activeElement), true, "a new route's name opens to type over")
      assert.equal(await page.getByRole("button", { name: "Save name" }).count(), 0, "no ✓ of its own: Create saves it")
      await name.fill("")
      await expectRequired(name)
      await name.fill("Home")
      assert.equal(await page.locator("[data-slot=name-edit]").getByRole("alert").innerText(), "Name in use")
      await name.fill("Streaming")
      const matchBox = card(page, 1).locator("[data-slot=match-box]")
      const exit = card(page, 1).getByRole("combobox", { name: "Exit of rule 1" })
      const bar = page.locator("[data-slot=draft-bar]")
      assert.equal(await create.getAttribute("aria-disabled"), null, "Create is a plain button while the rule waits")
      assert.equal(await create.isEnabled(), true)
      assert.doesNotMatch(await bar.innerText(), /Add a match|Pick an exit/, "the bar says nothing of the rule")
      assert.equal(await matchBox.getAttribute("data-needs"), "true", "a new route cues its empty match box at once, before Create")
      assert.match(await matchBox.getAttribute("class"), /border-warning\/60/, "the empty match box on the warning's edge")
      assert.doesNotMatch(await matchBox.getAttribute("class"), /border-dashed/, "the warning's edge is solid, as the Exit's")
      assert.match(await exit.getAttribute("class"), /border-warning\/60/, "the unset Exit on the warning's edge at once")
      assert.doesNotMatch(await exit.getAttribute("class"), /border-dashed/)
      assert.equal(await card(page, 1).locator("[aria-invalid=true], [data-slot=field-error]").count(), 0)
      const emptyCardH = (await card(page, 1).boundingBox()).height
      await create.click()
      await smart(page, 1).waitFor()
      assert.equal(await focusedIs(page, "[cmdk-input]"), true, "a press on Create opens the rule's matches on their search")
      assert.equal(await matchBox.getAttribute("data-needs"), "true", "the open rule still cues once Create was pressed")
      assert.doesNotMatch(await matchBox.getAttribute("class"), /border-dashed/)
      await expectRequired(box(page, 1))
      await expectRequired(exit)
      assert.equal(await card(page, 1).locator("[data-slot=field-error]").count(), 2)
      assert.doesNotMatch(await matchBox.getAttribute("class"), /border-warning/)
      assert.doesNotMatch(await exit.getAttribute("class"), /border-warning/)
      assert.notEqual(await matchBox.evaluate((el) => getComputedStyle(el).boxShadow), "none")
      await smart(page, 1).fill("example.net")
      await smart(page, 1).press("Enter")
      await page.keyboard.press("Escape")
      await until(async () => (await matchBox.getAttribute("data-needs")) === null, "a match clears its error")
      assert.equal(await box(page, 1).getAttribute("aria-invalid"), null)
      assert.equal(await card(page, 1).locator("[data-slot=field-error]").count(), 1)
      await until(() => focusedIs(page, "[data-part=matches]"), "the keys back on the matches")
      await expectRequired(exit)
      await create.focus()
      await page.keyboard.press("Enter")
      await opened(page).getByRole("option", { name: /^Block/ }).waitFor()
      assert.equal(await focusedIs(page, "[cmdk-input]"), true, "Enter on Create opens the rule's Exit on its search")
      await opened(page).getByRole("option", { name: /^Block/ }).click()
      assert.doesNotMatch(await exit.getAttribute("class"), /border-warning/, "an Exit picked clears its edge")
      assert.equal(await card(page, 1).locator("[aria-invalid=true], [data-slot=field-error]").count(), 0)
      const chipCardH = (await card(page, 1).boundingBox()).height
      assert.ok(Math.abs(emptyCardH - chipCardH) < 0.5, `empty card must match 1-chip height (${emptyCardH} -> ${chipCardH})`)
      const [mbH, exitH, fbH] = await Promise.all([
        matchBox.boundingBox().then((b) => b.height),
        exit.boundingBox().then((b) => b.height),
        page.locator("section[aria-label='Everything else']").boundingBox().then((b) => b.height),
      ])
      assert.deepEqual([mbH, exitH], [32, 32], "1-line match box and Exit share 32px height on desktop")
      assert.ok(Math.abs(chipCardH - fbH) < 0.5, `1-line rule (${chipCardH}) matches Everything else (${fbH})`)
      assert.equal(daemon.log().filter((r) => r.method === "PUT" && r.path.includes("/api/routes/")).length, 0, "nothing written before Create")
      await create.click()
      await page.waitForURL(/\/routes\/(?!new)[^/]+$/)
      const made = daemon.log().find((r) => r.method === "PUT" && r.path.includes("/api/routes/") && r.ifNoneMatch === "*")
      assert.equal(bodyOf(made).name, "Streaming")
      assert.deepEqual(bodyOf(made).rules, [{ inline: ["example.net"], refs: [], exit: { kind: "block" } }])
    } finally {
      await close()
    }
  })

  test("a wrapped Required message keeps the arrow beside the exit on a phone", async () => {
    seed()
    const { page, close } = await open("route/new", { width: 360, touch: true, locale: "ru-RU", theme: "light" })
    try {
      await page.locator("[data-slot=route-heading] input").fill("Дом")
      await page.locator("[data-slot=draft-bar]").getByRole("button", { name: "Создать" }).tap()
      const rule = page.locator("[data-rule]").first()
      await opened(page).waitFor()
      await page.keyboard.press("Escape")
      await opened(page).waitFor({ state: "hidden" })
      assert.deepEqual(await rule.locator("[data-slot=field-error]").allTextContents(), ["Обязательное поле", "Обязательное поле"])
      const arrow = await rule.locator("[data-part=exit-lead]").boundingBox()
      const exit = await rule.locator("[role=combobox]").boundingBox()
      assert.ok(Math.abs(arrow.y + arrow.height / 2 - exit.y - exit.height / 2) < 1)
      assert.ok(await rule.evaluate((el) => el.scrollWidth <= el.clientWidth))
    } finally { await close() }
  })

  test("a new route of a profile whose default is a proxy waits for Everything else's Exit: Create opens it, and writes only once one is picked", async () => {
    seed()
    const { page, close } = await open("route/new?fromProfile=roscom")
    try {
      const create = page.getByRole("group", { name: "New route" }).getByRole("button", { name: "Create" })
      await create.waitFor()
      const fallback = page.getByRole("combobox", { name: "Everything else exit" })
      assert.match(await fallback.innerText(), /^Select exit$/, "a proxy default is the owner's to pick, not Direct")
      assert.match(await fallback.getAttribute("class"), /border-warning\/60/, "a seeded route cues Everything else's unset Exit at once")
      assert.doesNotMatch(await fallback.getAttribute("class"), /border-dashed/)
      /* Every proxy bucket's rule takes an Exit, cued at once on its solid warning edge until one is picked; then Everything else is
       * all Create waits for. */
      let unset = 0
      for (let n = 1; n <= await cards(page).count(); n++) {
        const exit = card(page, n).getByRole("combobox", { name: `Exit of rule ${n}` })
        if (!/^Select exit$/.test(await exit.innerText())) continue
        unset++
        assert.match(await exit.getAttribute("class"), /border-warning\/60/, `rule ${n}'s unset Exit cued before Create`)
        assert.doesNotMatch(await exit.getAttribute("class"), /border-dashed/)
        await exit.click()
        await opened(page).getByRole("option", { name: /^Block/ }).click()
        assert.doesNotMatch(await exit.getAttribute("class"), /border-warning/, `rule ${n}'s Exit picked clears its edge`)
      }
      assert.ok(unset > 0, "the profile seeds rules whose Exit waits")
      await create.click()
      await opened(page).getByRole("option", { name: /^Direct/ }).waitFor()
      assert.equal(await focusedIs(page, "[cmdk-input]"), true, "a press on Create opens Everything else's Exit on its search")
      await expectRequired(fallback)
      assert.doesNotMatch(await fallback.getAttribute("class"), /border-warning/)
      assert.equal(daemon.log().filter((r) => r.method === "PUT" && r.path.includes("/api/routes/")).length, 0, "nothing written before an Exit is picked")
      await opened(page).getByRole("option", { name: /^Direct/ }).click()
      assert.equal(await fallback.getAttribute("aria-invalid"), null)
      assert.doesNotMatch(await fallback.getAttribute("class"), /border-warning/, "an Exit picked clears its edge")
      await create.click()
      await page.waitForURL(/\/routes\/(?!new)[^/]+$/)
      const made = daemon.log().find((r) => r.method === "PUT" && r.path.includes("/api/routes/") && r.ifNoneMatch === "*")
      assert.deepEqual(bodyOf(made).default, { kind: "direct" }, "the Exit picked, Direct only when chosen")
    } finally {
      await close()
    }
  })
})

describe("Opening a route", () => {
  test("the page opens with no control lit: Add rule takes no keys, nor does a rule the address names", async () => {
    seed()
    for (const path of ["routes/home", "routes/home?rule=h5"]) {
      const { page, close } = await open(path)
      try {
        await card(page, 5).waitFor()
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
        assert.equal(await focusedIs(page, "[data-add-rule]"), false, `${path}: Add rule left alone`)
        assert.equal(await page.locator("main h1, header h1").first().evaluate((el) => getComputedStyle(el).outlineStyle), "none", "the heading the shell focuses draws no ring")
        if (path.includes("?rule=")) {
          assert.equal(await card(page, 5).evaluate((el) => el === document.activeElement), true, `${path}: the keys land on the rule it names`)
          assert.equal(await card(page, 5).evaluate((el) => getComputedStyle(el).outlineStyle), "none", "which draws no ring")
        }
      } finally {
        await close()
      }
    }
  })

  test("on a phone a rule the address names stays in sight, the shell's scroll to the top and its focus of the heading left out", async () => {
    seed()
    const inSight = (page) => card(page, 5).evaluate((el) => {
      const r = el.getBoundingClientRect()
      return r.top >= 0 && r.top < innerHeight && r.bottom > 0
    })
    const scrolled = (page) => page.locator("[data-scroller]").evaluate((el) => el.scrollTop)
    const { page, close } = await open("routes/home?rule=h5", { width: 390, height: 844, touch: true })
    try {
      await card(page, 5).waitFor()
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.ok(await scrolled(page) > 0, "the page is scrolled down to it")
      assert.equal(await inSight(page), true, "rule 5 in the viewport as the page opens")
      assert.equal(await card(page, 5).evaluate((el) => el === document.activeElement), true, "and it holds the keys")
    } finally {
      await close()
    }
    const phone = await open("rulesets", { width: 390, height: 844, touch: true })
    try {
      const link = phone.page.locator("[data-slot=lists-cards]").getByRole("button", { name: "geosite.dat", exact: true })
      await link.click()
      const home = phone.page.locator('[data-slot=lists-cards] [data-slice="anthropic-beta"]').getByRole("link", { name: "Home", exact: true })
      await home.click()
      await phone.page.waitForURL(/\/routes\/home\?rule=h5$/)
      await card(phone.page, 5).waitFor()
      await phone.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))))
      assert.equal(await inSight(phone.page), true, "arrived from Rulesets, rule 5 stays in the viewport")
      assert.equal(await card(phone.page, 5).evaluate((el) => el === document.activeElement), true, "and the heading takes no keys from it")
    } finally {
      await phone.close()
    }
  })

  test("Add rule adds a blank rule with its matches open on their search", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await page.getByRole("button", { name: "Add rule", exact: true }).click()
      await card(page, 6).waitFor()
      assert.match(await box(page, 6).innerText(), /Add domains, IPs, or rulesets…/)
      await smart(page, 6).waitFor()
      assert.equal(await focusedIs(page, "[cmdk-input]"), true)
      await page.keyboard.press("Escape")
      await smart(page, 6).waitFor({ state: "detached" })
      await until(() => focusedIs(page, "[data-part=matches]"), "the keys back on the matches")
      const bar = page.locator("[data-slot=draft-bar]")
      assert.equal((await bar.locator("> div").first().innerText()).trim(), "Unsaved changes", "the bar quiet while the rule waits")
      assert.equal(await card(page, 6).locator("[data-slot=match-box]").getAttribute("data-needs"), "true", "the blank rule says it on its own box")
      assert.match(await card(page, 6).getByRole("combobox", { name: "Exit of rule 6" }).getAttribute("class"), /border-warning\/60/)
      assert.equal(await card(page, 5).locator("[data-slot=match-box]").getAttribute("data-needs"), null, "a complete rule draws no cue")
      assert.equal(await saveButton(page).getAttribute("aria-disabled"), null, "Save is a plain button while the rule waits")
      await saveButton(page).click()
      await smart(page, 6).waitFor()
      await until(() => focusedIs(page, "[cmdk-input]"), "a press on Save opens the blank rule's matches on their search")
      await expectRequired(box(page, 6))
      await expectRequired(card(page, 6).getByRole("combobox", { name: "Exit of rule 6" }))
      assert.equal(await card(page, 5).locator("[aria-invalid=true]").count(), 0)
      await page.keyboard.press("Escape")
      await smart(page, 6).waitFor({ state: "detached" })
      /* The closed popover hands the keys back to its trigger a task after it goes. */
      await until(() => focusedIs(page, "[data-part=matches]"), "the keys back on the matches")
      await saveButton(page).focus()
      await page.keyboard.press("Enter")
      await smart(page, 6).waitFor()
      await until(() => focusedIs(page, "[cmdk-input]"), "and so does Enter on it")
      assert.equal(puts().length, 0, "Save sent nothing")
      await page.keyboard.press("Escape")
      await card(page, 6).getByRole("button", { name: "Remove rule 6" }).click({ force: true })
      await until(async () => (await cards(page).count()) === 5, "the blank rule gone")
    } finally {
      await close()
    }
  })
})

describe("The route's search", () => {
  test("words mark the rules that hold them and dim the rest, every row as tall as it was", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await card(page, 5).waitFor()
      const before = (await card(page, 5).boundingBox()).height
      await search(page).fill("claude")
      await until(() => dims(card(page, 1)), "rule 1 dims")
      assert.equal(await dims(card(page, 5)), false)
      assert.equal(await chips(page, 5).locator("mark").first().innerText(), "claude")
      assert.equal((await card(page, 5).boundingBox()).height, before, "a search opens nothing")
    } finally {
      await close()
    }
  })

  test("a domain test names one winner and distinguishes the matching chips on winning and shadowed rules", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await search(page).fill("youtube.com")
      await search(page).press("Enter")
      await until(async () => (await card(page, 1).getAttribute("data-match")) === "won", "rule 1 wins")
      assert.ok((await card(page, 1).getAttribute("class")).includes("border-brand"), "the winner in the brand's ink")
      assert.equal(await card(page, 1).evaluate((el) => getComputedStyle(el, "::before").content), "none", "no bar beside it")
      await chips(page, 1).locator("[data-lit=won]").first().waitFor()
      assert.ok((await chips(page, 1).locator("[data-lit=won]").first().getAttribute("class")).includes("border-brand"), "its chip in the brand's edge")
      assert.equal(await page.locator("main [data-chip]:not([data-trouble]) svg:not([data-part=remove-match] svg):not([data-entity]), main [data-chip] .rounded-full").count(), 0, "no check or dot on a chip, only a ruleset's kind")
      assert.match(await chips(page, 1).locator("[data-chip]").first().innerText(), /youtube/, "the matched chip comes first")
      assert.equal(await card(page, 3).getAttribute("data-match"), "shadowed", "Google's tag holds youtube.com too")
      assert.equal(await dims(card(page, 3)), false, "a shadowed rule stays at full strength")
      await chips(page, 3).locator("[data-lit=shadowed]").first().waitFor()
      assert.equal(await dims(card(page, 2)), true, "a rule that misses dims")
      const def = page.getByRole("region", { name: "Everything else" })
      assert.equal(await def.getAttribute("data-match"), "missed")
      assert.equal(await dims(def), true)
      const words = await page.locator("main").innerText()
      assert.doesNotMatch(words, /Matched|Shadowed by|\bhas youtube|UDP\/443/, "the rows need no duplicate verdict text")
      const answer = page.getByRole("status").getByRole("button", { name: /^Rule 1 → / })
      await answer.waitFor()
      assert.ok(await search(page).evaluate((el) => el === document.activeElement), "typing leaves the keys in the search field")
      await answer.focus()
      await page.keyboard.press("Enter")
      assert.ok(await card(page, 1).evaluate((el) => el === document.activeElement))
      const match = requests("POST", "api/match").at(-1)
      assert.equal(bodyOf(match).draft.rules.length, 5, "the draft's rules go with the test")
      assert.equal(requests("PUT", "api/routes/home").length, 0, "a test writes nothing")
      await box(page, 1).click()
      await opened(page).locator("[cmdk-item][data-lit=won]").first().waitFor()
      assert.doesNotMatch(await opened(page).innerText(), /\bhas /)
    } finally {
      await close()
    }
  })

  test("a phone gets one answer under the field and a tap reveals the late or default rule", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 320, touch: true })
    try {
      const field = search(page)
      const result = page.getByRole("status").getByRole("button")
      for (const [destination, words, target] of [
        ["claude.ai", "Rule 5 → Paris", card(page, 5)],
        ["nothing.example", "Everything else → Direct", page.getByRole("region", { name: "Everything else" })],
        ["192.0.2.12", "Rule 4 → Direct", card(page, 4)],
      ]) {
        await field.fill(destination)
        await field.press("Enter")
        await result.filter({ hasText: words }).waitFor()
        assert.equal(await result.count(), 1)
        const input = await field.boundingBox()
        const answer = await result.boundingBox()
        assert.ok(answer.y >= input.y + input.height && answer.y + answer.height <= page.viewportSize().height)
        assert.ok(await field.evaluate((el) => el === document.activeElement))
        await result.tap()
        await until(() => target.evaluate((el) => el === document.activeElement && el.getBoundingClientRect().bottom > 0 && el.getBoundingClientRect().top < innerHeight), "focus and scroll reach the winning card")
        await field.fill("custom")
        assert.equal(await result.count(), 0, "plain search clears the old result")
      }
      assert.equal(puts().length, 0)
    } finally {
      await close()
    }
  })

  test("a domain no rule holds lights Everything else, and a private address says so beside the field", async () => {
    seed()
    const { page, close } = await open("routes/home")
    try {
      await search(page).fill("nothing.example")
      await search(page).press("Enter")
      const def = page.getByRole("region", { name: "Everything else" })
      await until(async () => (await def.getAttribute("data-match")) === "won", "Everything else wins")
      assert.ok((await def.getAttribute("class")).includes("border-brand"))
      assert.doesNotMatch(await def.innerText(), /Matched/)
      await search(page).fill("10.1.2.3")
      await search(page).press("Enter")
      await page.locator("[data-slot=test-status]").filter({ hasText: /Private/ }).waitFor()
      assert.equal(await page.getByRole("status").getByRole("button").count(), 0)
    } finally {
      await close()
    }
  })
})

describe("Deleting a route", () => {
  test("Delete asks, and a route no slot uses goes, the page with it", async () => {
    seed()
    const { page, close } = await open("routes/work")
    try {
      await page.getByRole("button", { name: "Delete Work" }).click()
      const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"))
      await dialog.getByRole("button", { name: /^Delete/ }).click()
      await until(() => requests("DELETE", "api/routes/work").some((r) => r.status >= 200 && r.status < 300), "the route deleted")
      await page.waitForURL((url) => !url.pathname.endsWith("/routes/work"))
    } finally {
      await close()
    }
  })

  test("the clients on a route are named, each a link to its tile", async () => {
    seed()
    const lib = homeLibrary()
    daemon.set({ ...lib, slots: new Map([["tv", slotView("tv", 1, { name: "Apple TV", exit: { kind: "route", route: "home" } }, lib.routes)]]) })
    const { page, close } = await open("routes/home")
    try {
      await page.getByRole("link", { name: "Apple TV" }).first().waitFor()
    } finally {
      await close()
    }
  })

  test("narrow and wide RouteSegment accessible names include their visible ping text at 390px, 1280px, and 150% text scale", async () => {
    const wcagNorm = (s) => s.replace(/[\u2000-\u206F\u2E00-\u2E7F\\'!"#$%&()*+,\-./:;<=>?@[\]^_`{|}~]/g, "").replace(/\s+/g, " ").trim().toLowerCase()
    const visibleText = (loc) => loc.evaluate((el) => {
      const walk = (n) => {
        if (n.nodeType === Node.TEXT_NODE) return n.nodeValue ?? ""
        if (n.nodeType !== Node.ELEMENT_NODE) return ""
        const cs = getComputedStyle(n)
        if (cs.display === "none" || cs.visibility === "hidden") return ""
        return [...n.childNodes].map(walk).join("")
      }
      return walk(el).replace(/\s+/g, " ").trim()
    })
    seed()
    for (const [width, scale, wantVisible] of [[390, "100%", /^\d+ ms$/], [1280, "100%", /^\d+ \/ \d+ ms$/], [700, "150%", /^\d+ ms$/]]) {
      const { page, close } = await open("routes/home", { width, touch: width < 640 })
      try {
        if (scale !== "100%") await page.evaluate((s) => { document.documentElement.style.fontSize = s }, scale)
        for (const [n, seg] of [[1, "pool"], [2, "server"]]) {
          const btn = card(page, n).locator(`button[data-slot=route-segment][data-segment=${seg}]`)
          await btn.waitFor()
          await until(async () => wantVisible.test(await visibleText(btn)), `${width}px ${scale} ${seg} visible ping`)
          const vis = await visibleText(btn)
          const name = await btn.getAttribute("aria-label")
          assert.ok(wcagNorm(name).includes(wcagNorm(vis)), `${width}px ${scale} ${seg}: "${name}" must include visible "${vis}"`)
        }
      } finally {
        await close()
      }
    }
  })

  test("sticky DraftBar sets scroll-padding-bottom on #main-content so keyboard focus clears the bar at desktop, 390px, and 150% text scale", async () => {
    const lib = homeLibrary()
    const base = lib.routes.get("home")
    const manyRules = Array.from({ length: 12 }, (_, i) => ({
      id: `r${i + 1}`,
      inline: [`rule-${i + 1}.example`],
      refs: [],
      exit: { kind: "direct" },
    }))
    daemon.set({ ...lib, routes: new Map([...lib.routes, ["home", { ...base, rules: manyRules }]]) })
    for (const { width, height, scale } of [
      { width: 1280, height: 600, scale: "100%" },
      { width: 390, height: 640, scale: "100%" },
      { width: 390, height: 640, scale: "150%" },
    ]) {
      const { page, close } = await open("routes/home", { width, height, touch: width < 640 })
      try {
        if (scale !== "100%") await page.evaluate((s) => { document.documentElement.style.fontSize = s }, scale)
        await card(page, 12).waitFor()
        // Dirty the draft so the sticky DraftBar mounts.
        await page.locator("[data-add-rule]").click()
        const bar = page.locator("[data-slot=draft-bar]")
        await bar.waitFor()
        const main = page.locator("#main-content")
        const barBox = await bar.boundingBox()
        const pad = await main.evaluate((el) => parseFloat(getComputedStyle(el).scrollPaddingBottom))
        assert.ok(pad >= barBox.height, `${width}x${height} @ ${scale}: scroll-padding-bottom (${pad}) >= DraftBar height (${barBox.height})`)

        // Scroll back to top and tab down through rules: every focused element outside DraftBar must clear DraftBar.top.
        await main.evaluate((el) => { el.scrollTop = 0 })
        await card(page, 1).getByRole("combobox", { name: "Exit of rule 1" }).focus()
        let checked = 0
        for (let step = 0; step < 90; step++) {
          await page.keyboard.press("Tab")
          const info = await page.evaluate(() => {
            const el = document.activeElement
            const barEl = document.querySelector("[data-slot=draft-bar]")
            const scroller = document.getElementById("main-content")
            if (!el || !barEl || !scroller || !scroller.contains(el)) return { stop: true }
            if (barEl.contains(el)) return { inBar: true }
            const r = el.getBoundingClientRect()
            const b = barEl.getBoundingClientRect()
            return { inBar: false, bottom: r.bottom, top: r.top, barTop: b.top, scrollTop: scroller.scrollTop, tag: el.tagName, label: el.getAttribute("aria-label") || el.textContent?.trim() }
          })
          if (info.stop || info.inBar) break
          if (info.scrollTop > 0) {
            checked++
            assert.ok(info.bottom <= info.barTop + 1, `${width}x${height} @ ${scale}: focused "${info.label}" bottom (${info.bottom}) must clear DraftBar top (${info.barTop})`)
          }
        }
        assert.ok(checked > 0, `${width}x${height} @ ${scale}: exercised keyboard focus scrolling past the fold`)

        // Discarding removes DraftBar and clears scroll-padding-bottom back to 0.
        await bar.getByRole("button", { name: "Discard", exact: true }).click()
        await bar.waitFor({ state: "detached" })
        const cleared = await main.evaluate((el) => parseFloat(getComputedStyle(el).scrollPaddingBottom))
        assert.equal(cleared, 0, `${width}x${height} @ ${scale}: scroll-padding-bottom clears when DraftBar unmounts`)
      } finally {
        await close()
      }
    }
  })

  test("narrowing across 52rem in webkit keeps every rule's match box inside its card without shrinking, and mid-widths stack early", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 1120, height: 800, engine: "webkit" })
    try {
      await card(page, 5).waitFor()
      for (const width of [1040, 960, 720, 560, 480]) {
        await page.setViewportSize({ width, height: 800 })
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
        const overflowed = await page.evaluate(() => [...document.querySelectorAll("[data-rule]")].map((li) => {
          const lr = li.getBoundingClientRect()
          const mb = li.querySelector("[data-slot=match-box]").getBoundingClientRect()
          return { key: li.dataset.rule, topDiff: Math.round(mb.top - lr.top), bottomDiff: Math.round(lr.bottom - mb.bottom) }
        }).filter((r) => r.topDiff < 0 || r.bottomDiff < 0))
        assert.deepEqual(overflowed, [], `width ${width}px: match box stays inside card`)
      }
      /* At 960px (main ~696px, 43.5rem) cards use the stacked 2-row arrangement so MatchBox stays wide instead of cramping chips,
       * and every rule + Everything else shares one aligned Exit combobox right edge. */
      await page.setViewportSize({ width: 960, height: 800 })
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      assert.equal(await card(page, 1).locator("[data-part=exit-lead]").isVisible(), true, "960px stacks exit under matches")
      const mbWidth = (await card(page, 1).locator("[data-slot=match-box]").boundingBox()).width
      assert.ok(mbWidth >= 500, `960px MatchBox keeps generous width: ${Math.round(mbWidth)}px`)
      const comboRights = await page.locator("[data-rule], section[aria-label='Everything else']").evaluateAll((els) => els.map((el) => Math.round(el.querySelector("[role=combobox]").getBoundingClientRect().right)))
      assert.equal(new Set(comboRights).size, 1, `960px Exit pickers align on one right edge: ${comboRights}`)
      /* Short viewports scroll strictly inside [data-scroller], never creating an outer window scrollbar. */
      await page.setViewportSize({ width: 960, height: 360 })
      await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
      const winScroll = await page.evaluate(() => ({ sh: document.documentElement.scrollHeight, ch: document.documentElement.clientHeight }))
      assert.equal(winScroll.sh, winScroll.ch, `no outer window scrollbar at 360px height: ${JSON.stringify(winScroll)}`)
    } finally {
      await close()
    }
  })

  test("offline rule segment opens ServerFact hover card with status, last online, and stability", async () => {
    const home = homeLibrary()
    const failed = daemon.catalogue().map((s) => (s.id === "l-par" ? { ...s, health: { ...s.health, verdict: "failed", current: true, incidents7d: 4 } } : s))
    daemon.set({ ...home, catalogue: failed })
    const { page, close } = await open("routes/home")
    try {
      const seg = card(page, 5).locator("[data-slot=route-segment]")
      await seg.waitFor()
      assert.match(await seg.innerText(), /Offline/)
      await seg.hover()
      const tip = page.locator("[data-radix-popper-content-wrapper]").filter({ hasText: "Offline · last online" })
      await tip.waitFor()
      assert.match(await tip.innerText(), /Server\s+Paris[\s\S]*Status\s+Offline · last online \S+[\s\S]*Stability\s+(High|Moderate|Low)/)
      const [comboBox, tipBox] = await Promise.all([card(page, 5).getByRole("combobox").boundingBox(), tip.boundingBox()])
      const overlapsExit = !(tipBox.x + tipBox.width <= comboBox.x || comboBox.x + comboBox.width <= tipBox.x || tipBox.y + tipBox.height <= comboBox.y || comboBox.y + comboBox.height <= tipBox.y)
      assert.equal(overlapsExit, false, "route segment hover card opens clear of the Exit picker")
      assert.equal(await page.locator("[data-slot=route-segment] img[title]").count(), 0, "flags inside ServerFact segments carry no native title")
      await seg.click()
      await until(async () => (await page.locator("[data-radix-popper-content-wrapper]").count()) === 0, "mouse click closes open ServerFact card")
    } finally {
      await close()
    }
  })

  test("clicking empty space in MatchBox opens and closes the match popover, while an entry's chip opens it on that entry", async () => {
    seed()
    const { page, close } = await open("routes/home", { width: 1280 })
    try {
      await card(page, 2).waitFor()
      const well = card(page, 2).locator("[data-slot=match-well]")
      await well.waitFor()
      const wellBox = await well.boundingBox()
      /* Click empty well area near the right side, clear of the chips on the left. */
      await page.mouse.click(wellBox.x + wellBox.width - 8, wellBox.y + wellBox.height / 2)
      await smart(page, 2).waitFor()
      /* Clicking empty well again closes cleanly without reopening. */
      await page.mouse.click(wellBox.x + wellBox.width - 8, wellBox.y + wellBox.height / 2)
      await until(async () => (await opened(page).count()) === 0, "clicking empty well while open closes popover")
      /* An entry's own chip opens the popover on that entry, not on the rule's list. */
      const customChip = chips(page, 1).locator("[data-chip]", { hasText: "custom.com" })
      const chipBox = await customChip.boundingBox()
      await page.mouse.click(chipBox.x + 12, chipBox.y + chipBox.height / 2)
      await editor(page).waitFor()
      assert.equal(await opened(page).count(), 0, "no list beside the entry")
    } finally {
      await close()
    }
  })
})

describe("editing an entry in its chip", () => {
  const withRoute = async (run, options) => {
    seed()
    const { page, close } = await open("routes/home", { width: 1280, ...options })
    try {
      await page.locator("[data-rule] [data-part=edit-match]").first().waitFor()
      await run(page)
    } finally { await close() }
  }

  test("Enter puts what is typed in its place, and its chip has the keys back with no card", () => withRoute(async (page) => {
    const chip = editOf(page, 1, "203.0.113.0/24")
    const [body, x, pill] = await Promise.all([chip.boundingBox(), chips(page, 1).getByRole("button", { name: "Remove 203.0.113.0/24", exact: true }).boundingBox(), chips(page, 1).locator("[data-chip]", { hasText: "203.0.113.0/24" }).boundingBox()])
    assert.deepEqual([pill.height, body.height, body.x - pill.x], [24, 22, 1], "the press fills the chip, inside its border")
    assert.ok(body.x + body.width <= x.x + 0.5, "up to its ×")
    await chip.hover()
    await page.locator("[role=tooltip]").filter({ hasText: /^Edit$/ }).waitFor()
    await chip.click()
    assert.deepEqual([await editor(page).inputValue(), await hasKeys(editor(page)), await editor(page).evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd))], ["203.0.113.0/24", true, "203.0.113.0/24"], "the entry, selected")
    assert.deepEqual([(await editing(page).innerText()).trim(), await editing(page).locator("[data-slot=chip-editor] > *").count()], ["Save", 1], "nothing but the entry and Save")
    assert.equal(await editing(page).locator("svg.lucide-pencil").count(), 1)
    assert.equal(await chips(page, 1).locator("[data-editing=true]").innerText(), "203.0.113.0/24")
    assert.equal(await chips(page, 1).locator("[data-editing=true]").evaluate((el) => getComputedStyle(el).borderTopStyle), "solid")
    /* A narrower range of the same addresses is no duplicate of the one it replaces. */
    await editor(page).fill("203.0.113.0/25")
    await page.keyboard.press("Enter")
    await editing(page).waitFor({ state: "detached" })
    assert.deepEqual(await entries(page, 1), ["custom.com", "203.0.113.0/25"])
    await until(() => hasKeys(editOf(page, 1, "203.0.113.0/25")), "the keys on the edited chip")
    assert.equal(await page.locator("[role=tooltip]").count(), 0)
    /* An entry before another keeps its place. */
    await editOf(page, 1, "custom.com").press("Enter")
    await editor(page).fill("full:shop.example")
    await editing(page).getByRole("button", { name: "Save", exact: true }).click()
    await editing(page).waitFor({ state: "detached" })
    assert.deepEqual(await entries(page, 1), ["full:shop.example", "203.0.113.0/25"])
    await saveButton(page).click()
    await until(() => puts().length === 1, "the save")
    assert.deepEqual(bodyOf(puts()[0]).rules[0].inline.map((s) => s.replace(/^domain:/, "")), ["full:shop.example", "203.0.113.0/25"])
  }))

  test("the entry as it was and Escape change nothing and give the keys back; a press elsewhere keeps them there", () => withRoute(async (page) => {
    const chip = editOf(page, 1, "custom.com")
    const closes = {
      "the same text": () => page.keyboard.press("Enter"),
      "the same entry said another way": async () => { await editor(page).fill("domain:CUSTOM.com"); await page.keyboard.press("Enter") },
      Escape: async () => { await editor(page).fill("other.example"); await page.keyboard.press("Escape") },
    }
    for (const [what, act] of Object.entries(closes)) {
      await chip.press("Enter")
      await editor(page).waitFor()
      await act()
      await editing(page).waitFor({ state: "detached" })
      await until(() => hasKeys(chip), `${what}: the keys back`)
      assert.deepEqual([await entries(page, 1), await unsaved(page).count()], [["custom.com", "203.0.113.0/24"], 0], what)
    }
    await chip.click()
    await search(page).click()
    await editing(page).waitFor({ state: "detached" })
    await page.waitForTimeout(100)
    assert.equal(await hasKeys(search(page)), true, "the pressed field has the keys")
    /* A second press of the chip closes it, and another chip's opens that one. */
    await chip.click()
    await editor(page).waitFor()
    await chip.click()
    await editing(page).waitFor({ state: "detached" })
    await chip.click()
    await editOf(page, 1, "203.0.113.0/24").click()
    await until(async () => (await editor(page).inputValue()) === "203.0.113.0/24", "the other entry")
    await page.waitForTimeout(100)
    assert.equal(await hasKeys(editor(page)), true)
    /* So does one of another rule, and one pressed while a rule's list is open. */
    await editOf(page, 4, "192.0.2.0/24").click()
    await until(async () => (await editor(page).inputValue()) === "192.0.2.0/24", "another rule's entry")
    await page.keyboard.press("Escape")
    await editing(page).waitFor({ state: "detached" })
    await box(page, 1).click()
    await smart(page, 1).waitFor()
    await editOf(page, 1, "203.0.113.0/24").click()
    await editor(page).waitFor()
    await page.waitForTimeout(100)
    assert.deepEqual([await hasKeys(editor(page)), await opened(page).count()], [true, 0])
  }))

  test("a refusal says why under the field and keeps the entry; an empty field takes nothing away", () => withRoute(async (page) => {
    await editOf(page, 1, "custom.com").click()
    const save = editing(page).getByRole("button", { name: "Save", exact: true })
    for (const [text, why] of [["10.0.0.1", "10.0.0.1: Private IP range"], ["not an entry", "not: Not a domain or IPv4 range"], ["203.0.113.0/24", "Already in this rule"], ["2001:db8::1", "2001:db8::1: IPv6 is not supported"]]) {
      await editor(page).fill(text)
      assert.equal(await editing(page).getByRole("alert").count(), 0, "nothing said while typing")
      await page.keyboard.press("Enter")
      assert.ok((await editing(page).getByRole("alert").innerText()).startsWith(why), text)
      assert.equal(await editor(page).getAttribute("aria-invalid"), "true")
      assert.equal(await editor(page).inputValue(), text)
    }
    await editor(page).fill("")
    await page.keyboard.press("Enter")
    assert.equal(await save.isDisabled(), true)
    assert.equal(await editing(page).count(), 1)
    assert.deepEqual([await entries(page, 1), await unsaved(page).count()], [["custom.com", "203.0.113.0/24"], 0])
  }))

  test("a × while an entry is edited closes it, and a ruleset's chip stays a link", () => withRoute(async (page) => {
    for (const [edited, removed, left] of [["203.0.113.0/24", "custom.com", ["203.0.113.0/24"]], ["203.0.113.0/24", "203.0.113.0/24", []]]) {
      await editOf(page, 1, edited).click()
      await editor(page).waitFor()
      await chips(page, 1).getByRole("button", { name: `Remove ${removed}`, exact: true }).click()
      await editing(page).waitFor({ state: "detached" })
      assert.deepEqual(await entries(page, 1), left)
    }
    assert.equal(await chips(page, 1).locator("[data-part=edit-match]").count(), 0, "no ruleset is edited here")
    assert.equal(await chips(page, 1).locator("a[data-part=open-ruleset]").count(), 3)
    /* + opens the rule's list, whatever was edited before. */
    await box(page, 1).click()
    await smart(page, 1).waitFor()
  }))

  for (const [width, locale] of [[320, "en-US"], [360, "en-US"], [320, "ru-RU"], [360, "ru-RU"]]) test(`fits and takes the keys under a finger at ${width}px in ${locale}`, () => withRoute(async (page) => {
    const chip = page.locator("[data-rule]").first().locator("[data-part=edit-match]").last()
    const pill = await chip.locator("xpath=..").boundingBox()
    assert.equal(pill.height, 36)
    assert.ok((await pressedWithin(chip)).y >= 43, "a finger's height")
    await chip.tap()
    await editor(page).waitFor()
    assert.equal(await hasKeys(editor(page)), true)
    await editor(page).fill("a-long-name-with-no-place-to-break.".repeat(5) + "example, 10.0.0.1")
    await page.keyboard.press("Enter")
    await editing(page).getByRole("alert").waitFor()
    const spills = await editing(page).evaluate((el) => [el, ...el.querySelectorAll("[data-slot=chip-editor], [data-slot=chip-editor] > *, [data-size=default]")].filter((at) => at.scrollWidth > at.clientWidth + 1 || at.getBoundingClientRect().right > innerWidth || at.getBoundingClientRect().left < 0).map((at) => at.outerHTML.slice(0, 120)))
    assert.deepEqual(spills, [])
    const before = await entries(page, 1)
    await page.getByRole("heading", { level: 1 }).tap()
    await editing(page).waitFor({ state: "detached" })
    assert.deepEqual([await entries(page, 1), await unsaved(page).count()], [before, 0], "a tap outside changes nothing")
  }, { width, locale, touch: true }))
})
