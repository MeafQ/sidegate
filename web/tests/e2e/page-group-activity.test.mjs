// The page end to end against the fake daemon: live group usage and switch history in Events.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, slotView } from "./fake-daemon.mjs"
import { servePage, daemon, open, requests, rule, seedGroups, until } from "./page-harness.mjs"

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

const filter = (page, name) => page.getByRole("combobox", { name, exact: true })
const rows = (page) => page.getByRole("main").locator("ol > li")
async function select(page, name, choice) {
  await filter(page, name).click()
  await page.getByRole("option", { name: choice, exact: true }).click()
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
      await select(page, "Groups", "All Aurora")
      assert.equal(await rows(page).count(), 2)
      assert.match(await rows(page).first().innerText(), /Server failed[\s\S]*EU/)
      assert.match(await rows(page).last().innerText(), /Lower ping[\s\S]*TV/)
      await until(() => new URL(page.url()).searchParams.get("group") === GROUP.group, "the address keeps the group")
      await page.reload()
      await until(async () => (await filter(page, "Groups").innerText()) === "All Aurora", "the group survives a reload")
      await select(page, "Connections", "EU")
      await until(async () => (await rows(page).count()) === 1, "a connection narrows the group")
      await select(page, "Reason", "Lower ping")
      await page.getByText("No match", { exact: true }).waitFor()
      await page.getByRole("button", { name: "Clear", exact: true }).click()
      assert.equal(await rows(page).count(), 4)
      assert.ok(await filter(page, "Connections").evaluate((e) => e === document.activeElement))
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
      await select(page, "Reason", "All reasons")
      assert.equal(await rows(page).count(), 2)
      await select(page, "Groups", "Everyone")
      await until(() => new URL(page.url()).search === "?group=all", "all is an ID")
      assert.equal(await rows(page).count(), 1)
      assert.match(await rows(page).innerText(), /Server failed/)
    } finally {
      await close()
    }
  })

  test("a narrow Russian layout keeps a long group name in the toolbar and the filters usable", async () => {
    const name = "Очень длинное имя группы для проверки расположения"
    daemon.set({ groups: new Map([[GROUP.group, groupView(GROUP.group, 1, { name, members: rule(["aurora"]) })]]),
      switches: [moved("mine", GROUP, ["eu"], "failureMove", 5)] })
    const { page, close } = await open("events", { width: 320, touch: true, locale: "ru-RU" })
    try {
      await select(page, "Группы", name)
      await rows(page).first().waitFor()
      for (const trigger of await page.getByRole("main").getByRole("combobox").all()) {
        const box = await trigger.boundingBox()
        assert.ok(box.x >= 0 && box.x + box.width <= 320)
      }
      assert.ok(await page.getByRole("main").evaluate((e) => e.scrollWidth <= e.clientWidth))
    } finally {
      await close()
    }
  })
})
