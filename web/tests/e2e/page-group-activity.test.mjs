// The page end to end against the fake daemon: live group usage and switch history in Events.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, slotView } from "./fake-daemon.mjs"
import { ENGINES, servePage, daemon, open, opened, openHolding, requests, rule, seedGroups, until } from "./page-harness.mjs"

servePage()

const GROUP = { kind: "group", group: "all-aurora" }
const switchReads = () => requests("GET", "api/switches").length
/** A slot on the group, running on `server` as the slot reports it. */
const onServer = (id, name, server) => {
  const slot = slotView(id, 1, { name, exit: GROUP })
  return { ...slot, server, appliedServer: server, runtime: { ...slot.runtime, applied: { kind: "up", server } } }
}
const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60e3).toISOString()
const moved = (id, owner, slots, reason, minutesAgo, from = "l-fra", to = "l-ams") => ({
  id, owner, slots, intent: 1, from: { kind: "up", server: from }, to: { kind: "up", server: to }, reason, evidence: [], requestedAt: at(minutesAgo), appliedAt: at(minutesAgo),
})

const filter = (page, name = "Filter") => page.getByRole("button", { name, exact: true })
const chip = (page, name) => filter(page, `Edit ${name} filter`)
const option = (page, name) => opened(page).getByRole("option").filter({ has: page.getByText(name, { exact: true }) })
/** The events, and not the two rows drawn in their place while they are read: that list alone has a name. */
const rows = (page) => page.getByRole("main").locator("ol:not([aria-label]) > li")
async function tab(page, name, trigger = "Filter") {
  await filter(page, trigger).click()
  const button = opened(page).getByRole("tab", { name, exact: true })
  if (await button.getAttribute("aria-selected") !== "true") await button.click()
}
async function dismiss(page) {
  await page.keyboard.press("Escape")
  await opened(page).waitFor({ state: "detached" })
}
async function select(page, name, ...choices) {
  await tab(page, name)
  for (const choice of choices) await option(page, choice).click()
  await dismiss(page)
}

describe("group activity", () => {
  test("the group shows live usage once and leaves the history read to Events", async () => {
    daemon.set({ slots: new Map([["eu", onServer("eu", "EU", "l-ams")], ["tv", onServer("tv", "TV", "l-fra")]]) })
    const { page, close } = await open("groups/all-aurora")
    try {
      await page.locator("tbody tr").first().waitFor()
      const heading = page.locator("[data-slot=group-heading] + [data-slot=used-by]")
      for (const name of ["EU", "TV"]) assert.equal(await heading.getByText(name, { exact: true }).count(), 1)
      assert.equal(await page.getByRole("button", { name: "Last switch" }).count(), 0)
      assert.equal(switchReads(), 0)
    } finally {
      await close()
    }
  })

  test("the event owner decides which group switched, even when a connection has since moved", async () => {
    seedGroups()
    daemon.set({
      slots: new Map([["eu", onServer("eu", "EU", "l-ams")], ["tv", slotView("tv", 1, { name: "TV", exit: { kind: "direct" } })]]),
      switches: [
        moved("client", { kind: "slot", slot: "eu" }, ["eu"], "exitChanged", 2),
        moved("other", { kind: "group", group: "mine" }, ["eu"], "failureMove", 4),
        moved("own", GROUP, ["eu"], "failureMove", 12),
        moved("older", GROUP, ["tv"], "improvementMove", 90),
      ],
    })
    const { page, close } = await open("events")
    try {
      await until(async () => (await rows(page).count()) === 4, "the timeline has all four moves")
      await select(page, "Pool", "All Aurora")
      assert.equal(await rows(page).count(), 2)
      assert.match(await rows(page).first().innerText(), /Server failed[\s\S]*EU/)
      assert.match(await rows(page).last().innerText(), /Lower ping[\s\S]*TV/)
      await until(() => new URL(page.url()).searchParams.get("group") === GROUP.group, "the address keeps the group")
      await page.reload()
      await until(async () => (await chip(page, "Pool").innerText()).includes("All Aurora"), "the group survives a reload")
      await select(page, "Connection", "EU")
      await until(async () => (await rows(page).count()) === 1, "a connection narrows the group")
      await select(page, "Event type", "Lower ping")
      await page.getByText("No match", { exact: true }).waitFor()
      await page.getByRole("button", { name: "Clear", exact: true }).click()
      assert.equal(await rows(page).count(), 4)
      assert.ok(await filter(page).evaluate((e) => e === document.activeElement))
      await until(() => !new URL(page.url()).search, "Clear drops all three filters")
    } finally {
      await close()
    }
  })

  test("a group whose ID is all can be selected, and an unknown group leaves the other filters intact", async () => {
    daemon.set({
      groups: new Map([["all", groupView("all", 1, { name: "Everyone", members: rule(["aurora"]) })]]),
      switches: [
        moved("other", { kind: "slot", slot: "eu" }, ["eu"], "exitChanged", 3),
        moved("ours", { kind: "group", group: "all" }, ["eu"], "failureMove", 2),
      ],
    })
    const { page, close } = await open("events?group=gone&reason=failureMove")
    try {
      await until(() => new URL(page.url()).search === "?reason=failureMove", "drop the unknown group alone")
      await filter(page, "Remove Event type filter").click()
      assert.equal(await rows(page).count(), 2)
      await select(page, "Pool", "Everyone")
      await until(() => new URL(page.url()).search === "?group=all", "all is an ID")
      assert.equal(await rows(page).count(), 1)
      assert.match(await rows(page).innerText(), /Server failed/)
    } finally {
      await close()
    }
  })

  test("Server matches either end once, skips probes and includes server replacements", async () => {
    const same = moved("same", GROUP, ["eu"], "revisionChanged", 3, "l-fra", "l-fra")
    const probe = { server: "l-fra", kind: "activeProbe", verdict: "succeeded", target: "example.com", round: 1, at: at(4), pingMs: 20, newConnectionMs: null }
    daemon.set({
      switches: [
        moved("from", GROUP, ["eu"], "failureMove", 1),
        moved("to", GROUP, ["eu"], "recovery", 2, "l-par", "l-fra"),
        same,
        { ...moved("probe", GROUP, ["eu"], "slownessMove", 4, "l-par", "l-ams"), evidence: [probe] },
      ],
      replaced: [{ source: "aurora", server: "l-fra", label: "Frankfurt", previousLabel: "Frankfurt old", at: at(5) }],
    })
    const { page, close } = await open("events")
    try {
      await until(async () => (await rows(page).count()) === 5, "both reads landed")
      await tab(page, "Server")
      const search = opened(page).locator("[cmdk-input]")
      await search.fill("Frankfurt old")
      const frankfurt = option(page, "Frankfurt · Aurora")
      assert.match(await frankfurt.innerText(), /4$/)
      await frankfurt.click()
      assert.equal(await frankfurt.getAttribute("aria-checked"), "true")
      await dismiss(page)
      assert.equal(await rows(page).count(), 4)
      assert.doesNotMatch((await rows(page).allInnerTexts()).join(" "), /Slow/)
      await select(page, "Event type", "Server failed", "Server replaced")
      assert.equal(await rows(page).count(), 2)
      await page.reload()
      await until(async () => (await rows(page).count()) === 2, "two types intersect the server on reload")
      assert.match(await rows(page).last().innerText(), /Server replaced/)
      await select(page, "Connection", "EU")
      assert.equal(await rows(page).count(), 1, "a replacement has no connection")
      await filter(page, "Remove Connection filter").click()
      await chip(page, "Event type").click()
      assert.equal(await opened(page).getByRole("tab", { name: "Server", exact: true }).count(), 0)
      await opened(page).getByRole("radio", { name: "is none of" }).click()
      await dismiss(page)
      assert.equal(await rows(page).count(), 2)
      assert.match(await rows(page).first().innerText(), /Recovered/)
      assert.match(await rows(page).last().innerText(), /Server updated/)
      await page.reload()
      await rows(page).first().getByText("Recovered").waitFor()
      assert.equal(await rows(page).count(), 2)
    } finally { await close() }
  })

  test("Events searches across names and event types, keeps filters on clear and restores the search on reload", async () => {
    daemon.set({
      slots: new Map([["eu", onServer("eu", "Office", "l-ams")], ["tv", onServer("tv", "TV", "l-fra")]]),
      groups: new Map([[GROUP.group, groupView(GROUP.group, 1, { name: "Northern", members: rule(["aurora"]) })]]),
      switches: [
        moved("fail", GROUP, ["eu"], "failureMove", 1),
        moved("back", GROUP, ["tv"], "recovery", 2, "l-ams", "l-fra"),
        moved("own", { kind: "slot", slot: "eu" }, ["eu"], "exitChanged", 3, "l-par", "l-ams"),
      ],
      replaced: [{ source: "aurora", server: "retired", label: "Oslo", previousLabel: "Norway", at: at(4) }],
    })
    const { page, close } = await open("events")
    try {
      const bar = page.locator("[data-slot=filter-controls]")
      const search = bar.getByRole("textbox", { name: "Search events" })
      const count = bar.getByRole("status")
      await count.getByText("4 events").waitFor()
      await rows(page).first().getByText("Frankfurt", { exact: true }).waitFor()
      assert.equal(await search.getAttribute("placeholder"), "Search")
      assert.equal((await bar.locator("[data-slot=input-group]").boundingBox()).width, 224)
      assert.equal(await filter(page).locator("svg.lucide-list-filter").count(), 1)
      await search.fill("Norway aurora")
      assert.equal(await count.innerText(), "1 of 4 events")
      assert.match(await rows(page).innerText(), /Server replaced/)
      await search.fill("NORTHERN   frankfurt")
      assert.equal(await count.innerText(), "2 of 4 events")
      await select(page, "Connection", "Office")
      assert.equal(await count.innerText(), "1 of 4 events")
      await search.fill("recovered")
      assert.equal(await count.innerText(), "0 of 4 events")
      await page.getByRole("main").getByText("Clear search", { exact: true }).click()
      assert.ok(await search.evaluate((e) => e === document.activeElement))
      assert.equal(await count.innerText(), "2 of 4 events")
      assert.equal(await chip(page, "Connection").count(), 1)
      await search.fill("failed office")
      await until(() => new URL(page.url()).searchParams.get("q") === "failed office", "search in the Events address")
      await page.reload()
      await rows(page).first().getByText("Server failed").waitFor()
      assert.equal(await search.inputValue(), "failed office")
      assert.equal(await count.innerText(), "1 of 4 events")
      await search.press("Escape")
      assert.equal(await count.innerText(), "2 of 4 events")
      await until(() => new URL(page.url()).search === "?client=eu", "Escape leaves the connection in the address")
    } finally { await close() }
  })

  test("a search keeps focus as server names arrive and includes events beyond the first 25", async () => {
    daemon.set({ switches: [
      ...Array.from({ length: 25 }, (_, i) => moved("m" + i, GROUP, ["eu"], "failureMove", i + 1)),
      moved("older", GROUP, ["eu"], "recovery", 40, "l-par", "l-fra"),
    ] })
    const { page, release, close } = await openHolding("events", "api/servers")
    try {
      const search = page.getByRole("textbox", { name: "Search events" })
      await until(async () => (await rows(page).count()) === 25, "the first 25 events")
      await search.fill("Paris")
      await page.getByRole("list", { name: "Loading events" }).waitFor()
      await release()
      await rows(page).first().getByText("Recovered").waitFor()
      assert.equal(await rows(page).count(), 1)
      assert.ok(await search.evaluate((e) => e === document.activeElement))
    } finally { await close() }
  })

  for (const engine of ENGINES) test(`typing a search keeps an opened event as it is and writes the address a few times at most (${engine})`, async () => {
    const checked = { kind: "activeProbe", server: "l-ams", target: "one.one.one.one", round: 1, verdict: "succeeded", pingMs: 40, newConnectionMs: 120, at: at(1) }
    daemon.set({ switches: [{ ...moved("open", GROUP, ["eu"], "failureMove", 1), evidence: [checked] }, moved("other", GROUP, ["eu"], "recovery", 2, "l-par", "l-fra")] })
    const { page, close } = await open("events", { engine })
    try {
      const toggle = rows(page).first().locator("[data-slot=row-press]")
      await toggle.click()
      await rows(page).first().getByRole("table").waitFor()
      await toggle.evaluate((el) => { el.dataset.sameRow = "" })
      await page.evaluate(() => {
        window.addressWrites = 0
        const replace = history.replaceState
        history.replaceState = function (...args) { window.addressWrites++; return replace.apply(this, args) }
      })
      const search = page.getByRole("textbox", { name: "Search events" })
      /* The same word over and over still finds the event, letter by letter. */
      const text = "frankfurt ".repeat(12).trim()
      await search.pressSequentially(text)
      await until(() => new URL(page.url()).searchParams.get("q") === text, "the whole search in the address")
      assert.equal(await search.inputValue(), text)
      const writes = await page.evaluate(() => window.addressWrites)
      assert.ok(writes < text.length / 3, `${writes} writes for ${text.length} letters`)
      assert.equal(await rows(page).first().locator("[data-slot=row-press][data-same-row]").getAttribute("aria-expanded"), "true", "the same row, still open")
    } finally { await close() }
  })

  test("a saved server filter waits for replacements and still names a server absent from today's list", async () => {
    daemon.set({
      switches: [moved("other", GROUP, ["eu"], "failureMove", 1)],
      replaced: [{ source: "aurora", server: "retired", label: "Oslo", previousLabel: "Norway", at: at(2) }],
    })
    const { page, release, close } = await openHolding("events?server=retired", "api/replaced")
    try {
      await until(() => switchReads() > 0, "switches answered")
      await page.getByRole("list", { name: "Loading events" }).waitFor()
      assert.equal(new URL(page.url()).search, "?server=retired")
      await release()
      await rows(page).first().getByText("Server replaced").waitFor()
      assert.equal(await rows(page).count(), 1)
      assert.match(await chip(page, "Server").innerText(), /Oslo/)
    } finally { await close() }
  })

  test("Pool combines groups, sources and All servers by the owner at the time, even with colliding IDs", async () => {
    daemon.set({
      groups: new Map([["aurora", groupView("aurora", 1, { name: "Northern", members: rule(["aurora"]) })]]),
      switches: [
        moved("group", { kind: "group", group: "aurora" }, ["eu"], "failureMove", 1),
        moved("source", { kind: "source", source: "aurora" }, ["eu"], "slownessMove", 2),
        moved("all", { kind: "builtin", builtin: "all" }, ["eu"], "recovery", 3),
        moved("own", { kind: "slot", slot: "eu" }, ["eu"], "exitChanged", 4),
      ],
      replaced: [{ source: "aurora", server: "l-fra", label: "Frankfurt", previousLabel: "FRA", at: at(5) }],
    })
    const { page, close } = await open("events")
    try {
      await select(page, "Pool", "Aurora", "All servers")
      assert.equal(await rows(page).count(), 2)
      assert.match(await rows(page).first().innerText(), /Slow[\s\S]*Aurora/)
      assert.match(await rows(page).last().innerText(), /Recovered[\s\S]*All servers/)
      await page.reload()
      await until(async () => (await rows(page).count()) === 2, "both pools survived reload")
      await chip(page, "Pool").click()
      await option(page, "Northern").click()
      await dismiss(page)
      assert.equal(await rows(page).count(), 3)
      await filter(page, "Remove Pool filter").click()
      assert.equal(await rows(page).count(), 5)
    } finally { await close() }
  })

  test("a narrow Russian layout keeps a long group name in the toolbar and the filters usable", async () => {
    const name = "Очень длинное имя группы для проверки расположения"
    daemon.set({ groups: new Map([[GROUP.group, groupView(GROUP.group, 1, { name, members: rule(["aurora"]) })]]),
      switches: [moved("mine", GROUP, ["eu"], "failureMove", 5)] })
    const { page, close } = await open("events", { width: 320, touch: true, locale: "ru-RU" })
    try {
      const search = page.getByRole("textbox", { name: "Поиск событий" })
      assert.equal(await search.getAttribute("placeholder"), "Поиск")
      await search.fill("длинное")
      await rows(page).first().waitFor()
      await search.press("Escape")
      await tab(page, "Пул", "Фильтр")
      const tabs = opened(page).getByRole("tab").locator("span.truncate")
      assert.deepEqual(await tabs.allTextContents(), ["Подключение", "Сервер", "Тип события", "Пул"])
      assert.ok(await tabs.evaluateAll((els) => els.every((el) => el.scrollWidth <= el.clientWidth)), "no clipped tab labels")
      await option(page, name).tap()
      await dismiss(page)
      await rows(page).first().waitFor()
      for (const trigger of await page.locator("[data-slot=filter-controls]").getByRole("button").all()) {
        const box = await trigger.boundingBox()
        assert.ok(box.x >= 0 && box.x + box.width <= 320)
      }
      assert.ok(await page.getByRole("main").evaluate((e) => e.scrollWidth <= e.clientWidth))
    } finally {
      await close()
    }
  })
})
