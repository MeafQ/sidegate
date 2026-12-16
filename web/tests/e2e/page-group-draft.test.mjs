// The page end to end against the fake daemon: a new group's draft and a group's ticks.
import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { groupView, server } from "./fake-daemon.mjs"
import {
  servePage, addMenu, BASE, boxOf, daemon, dimmed, draftGroup, holdWrites, nav, open, openFilter, OUTSIDE, requests,
  rowOf, rule, saveBar, saveButton, seedGroups, showOthers, STORED_GROUP, tableOf, textChip, tickedOf, toast, until,
} from "./page-harness.mjs"

servePage()

test("a group UniFi OS will return to warns before removing its last server and clears the warning on repair", async () => {
  const group = groupView("mine", 1, { name: "Management", members: rule([], [], "ticked"), ticked: ["l-ams"] }, [{ kind: "gatewayRevert" }])
  daemon.set({ groups: new Map([["mine", group]]) })
  const { page, close } = await open("groups/mine", { width: 390 })
  try {
    const warning = page.getByText(/UniFi OS uses this group/)
    await boxOf(page, "Amsterdam").click()
    await warning.waitFor()
    assert.equal(requests("PUT", "api/groups/mine").length, 0)
    await showOthers(page)
    await boxOf(page, "Frankfurt").click()
    await warning.waitFor({ state: "hidden" })
    assert.ok(await saveButton(page).isEnabled())
  } finally {
    await close()
  }
})

test("a gateway group waits for its filter preview before saving the last member away", async () => {
  const group = groupView("mine", 1, { name: "Management", members: rule(["aurora"], [], "ticked"), ticked: ["l-ams"] }, [{ kind: "gateway" }])
  daemon.set({ groups: new Map([["mine", group]]) })
  const { page, close } = await open("")
  const { promise, resolve } = Promise.withResolvers()
  try {
    await page.route("**/api/groups/preview", async (r) => { await promise; await r.continue() })
    await page.goto(daemon.url + "groups/mine")
    await boxOf(page, "Amsterdam").click()
    await page.getByText(/Checking servers…/).waitFor()
    assert.ok(await saveButton(page).isDisabled())
    resolve()
    await page.getByText(/Saving leaves it without a server/).waitFor()
    assert.ok(await saveButton(page).isEnabled())
  } finally {
    resolve()
    await close()
  }
})

describe("a new group's draft", () => {
  /** What the group writes sent: creates and replaces, not the previews. */
  const groupPuts = () => daemon.log().filter((r) => r.method === "PUT" && /\/api\/groups\/[^/]+$/.test(r.path))
  const add = (page) => nav(page).getByRole("button", { name: "Add", exact: true })
  const createButton = (page) => saveBar(page).getByRole("button", { name: "Create", exact: true })
  const cancelOf = (page) => saveBar(page).getByRole("button", { name: "Cancel", exact: true })

  test("17. Add, Group opens a draft that stores nothing: its name in focus, Add the list's current entry, no entry of its own, no option in the Exit menu, and Save off", async () => {
    for (const width of [1440, 390]) {
      const { page, context, close } = await open("servers", { width })
      try {
        await page.locator("tbody tr").first().waitFor()
        if (width < 768) await page.getByRole("button", { name: "Menu" }).click()
        await draftGroup(page)
        await until(() => page.evaluate(() => document.activeElement?.getAttribute("aria-label") === "Name of New group"), `${width} px: the name in focus`)
        await page.keyboard.type("Hand picked")
        await page.keyboard.press("Enter")
        await page.getByRole("heading", { name: "Hand picked" }).waitFor()
        assert.ok(await createButton(page).isDisabled(), `${width} px: Save off while the draft holds nothing`)
        const bar = page.locator("[data-slot=draft-bar]")
        assert.ok(await bar.getByText("Add a filter or select servers", { exact: true }).isVisible(), `${width} px: the bar says what Create waits for`)
        await boxOf(page, "Paris").click()
        await until(async () => (await bar.getByText("Add a filter or select servers", { exact: true }).count()) === 0, `${width} px: and stops once a tick gives it something`)
        if (width < 768) await page.getByRole("button", { name: "Menu" }).click()
        assert.equal(await add(page).getAttribute("aria-current"), null, `${width} px: Add does not highlight as current page`)
        assert.equal(await nav(page).getByRole("link", { name: /Hand picked|New group/ }).count(), 0, `${width} px: no entry of its own`)
        if (width < 768) await page.keyboard.press("Escape")
        const other = await context.newPage()
        await other.goto(daemon.url)
        await other.getByRole("combobox", { name: "Exit of EU" }).click()
        await other.getByRole("dialog").getByRole("option", { name: /All Aurora/ }).waitFor()
        assert.equal(await other.getByRole("dialog").getByRole("option", { name: /Hand picked|New group/ }).count(), 0, `${width} px: no option in the Exit menu`)
        assert.deepEqual(groupPuts(), [], `${width} px: nothing stored`)
        assert.ok(await tickedOf(page, "Paris"), `${width} px: the draft is as it was`)
      } finally {
        await close()
      }
      daemon.reset()
    }
  })

  test("17. a draft's boxes take no tick while its Save is out, so the group it opens holds every tick it showed", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.press("Enter")
      await boxOf(page, "Paris").click()
      await until(async () => await createButton(page).isEnabled(), "Save on with a tick")
      const door = holdWrites(page, /\/api\/groups\/(?!preview$)[^/]+$/)
      await door.install()
      await createButton(page).click()
      await boxOf(page, "Amsterdam").click({ force: true })
      await page.waitForTimeout(200)
      assert.equal(await tickedOf(page, "Amsterdam"), false, "a tick while the create is out isn't taken")
      assert.equal(await boxOf(page, "Amsterdam").getAttribute("aria-disabled"), "true", "and its box says so")
      await door.release()
      await page.waitForURL(STORED_GROUP)
      const id = new URL(page.url()).pathname.split("/").at(-1)
      assert.deepEqual(daemon.group(id).ticked, ["l-par"])
      await showOthers(page)
      assert.equal(await tickedOf(page, "Amsterdam"), false)
    } finally {
      await close()
    }
  })

  test("17. a draft's filters take no edit while its Save is out: the × of the Selection is Selected a tick set is off, and the group it opens has nothing left to save", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.press("Enter")
      await boxOf(page, "Paris").click()
      await until(async () => await createButton(page).isEnabled(), "Save on with a tick")
      const door = holdWrites(page, /\/api\/groups\/(?!preview$)[^/]+$/)
      await door.install()
      await createButton(page).click()
      const remove = page.getByRole("button", { name: "Remove Selection filter" })
      assert.equal(await remove.isDisabled(), true, "the chip's × takes no press while the create is out")
      await remove.click({ force: true })
      await page.waitForTimeout(200)
      assert.equal(await tickedOf(page, "Paris"), true, "Paris stays ticked")
      await door.release()
      await page.waitForURL(STORED_GROUP)
      const id = new URL(page.url()).pathname.split("/").at(-1)
      assert.deepEqual([daemon.group(id).ticked, daemon.group(id).members.box], [["l-par"], "ticked"])
      await page.locator(`div[data-control="group:${id}"]`).waitFor()
      await page.getByRole("group", { name: "Selection filter" }).waitFor()
      assert.equal(await saveBar(page).count(), 0, "nothing left to save on the group it opens")
    } finally {
      await close()
    }
  })

  test("17. a draft's Save after no answer, ticked since, makes the group it sent and opens it with every tick", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      await draftGroup(page)
      await page.keyboard.press("Enter")
      await boxOf(page, "Paris").click()
      await until(async () => await createButton(page).isEnabled(), "Save on with a tick")
      let release
      const held = new Promise((done) => { release = done })
      await page.route("**/api/state", async (r) => { await held; await r.continue().catch(() => {}) })
      let first = null
      await page.route(/\/api\/groups\/(?!preview$)[^/]+$/, async (r) => {
        if (r.request().method() !== "PUT") return r.continue()
        first ??= r.request().postData()
        if (r.request().postData() !== first) return r.continue()
        await r.fetch()
        return r.abort("connectionreset")
      })
      await createButton(page).click()
      await page.clock.fastForward(31_000)
      await page.locator("[data-slot=draft-bar]").getByText("Request timed out", { exact: true }).waitFor()
      assert.equal(await toast(page, "timed out").count(), 0, "the bar says it, and no toast does")
      await boxOf(page, "Amsterdam").click()
      await until(async () => await tickedOf(page, "Amsterdam"), "Amsterdam ticked after no answer")
      await createButton(page).click()
      await until(() => groupPuts().some((w) => w.status === 200 && JSON.parse(w.body).ticked.length === 2) || groupPuts().some((w) => w.status === 412), "the second Save answered")
      release()
      for (let i = 0; i < 4 && !STORED_GROUP.test(page.url()); i++) {
        await page.clock.fastForward(11_000)
        await page.waitForTimeout(300)
      }
      await page.waitForURL(STORED_GROUP)
      const id = new URL(page.url()).pathname.split("/").at(-1)
      assert.deepEqual(daemon.group(id).ticked.toSorted(), ["l-ams", "l-par"], "the group opened holds both ticks")
      assert.ok(await tickedOf(page, "Paris") && (await tickedOf(page, "Amsterdam")), "and its tab shows them")
    } finally {
      await close()
    }
  })

  /** A draft ticked at Paris whose Save lands at the daemon and loses every answer, with the view's reads held: Request timed out in
   * its bar, with its Retry, and no toast. */
  async function draftLandedUnheard(page, name = "") {
    await draftGroup(page)
    await page.keyboard.type(name)
    await page.keyboard.press("Enter")
    await boxOf(page, "Paris").click()
    await until(async () => await createButton(page).isEnabled(), "Save on with a tick")
    let release
    const held = new Promise((done) => { release = done })
    await page.route("**/api/state", async (r) => { await held; await r.continue().catch(() => {}) })
    const creates = []
    await page.route(/\/api\/groups\/(?!preview$)[^/]+$/, async (r) => {
      if (r.request().method() !== "PUT" || r.request().headers()["if-none-match"] !== "*") return r.continue()
      creates.push({ path: new URL(r.request().url()).pathname, key: r.request().headers()["idempotency-key"] })
      await r.fetch()
      return r.abort("connectionreset")
    })
    await createButton(page).click()
    await page.clock.fastForward(31_000)
    await page.locator("[data-slot=draft-bar]").getByText("Request timed out", { exact: true }).waitFor()
    assert.equal(await toast(page, "timed out").count(), 0, "the bar says it, and no toast does")
    return { creates, release }
  }
  test("17. after no answer, Cancel asks before the typed draft goes, and the question's Discard leaves with the bar's Retry, saying nothing after", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      const { creates, release } = await draftLandedUnheard(page, "Fast EU")
      const sent = creates.length
      await cancelOf(page).click()
      const ask = page.getByRole("alertdialog")
      await ask.getByRole("heading", { name: "Discard changes?" }).waitFor()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.equal(new URL(page.url()).pathname, BASE + "groups/new", "the question's Keep editing stays on the draft")
      await cancelOf(page).click()
      await ask.getByRole("button", { name: "Discard" }).click()
      await page.waitForURL(/\/servers$/)
      await page.clock.fastForward(1_000)
      assert.equal(await toast(page, "timed out").count(), 0, "Discard takes the no answer, and no toast says it after")
      release()
      await page.clock.fastForward(31_000)
      assert.equal(creates.length, sent, "nothing sent after")
    } finally {
      await close()
    }
  })

  test("17. after no answer, a draft unticked back to fresh by hand leaves by Cancel without asking, and Cancel takes the Retry", async () => {
    const { page, close } = await open("servers", { clock: true })
    try {
      const { creates } = await draftLandedUnheard(page)
      await boxOf(page, "Paris").click()
      await until(async () => !(await tickedOf(page, "Paris")), "Paris unticked by hand")
      await page.getByRole("button", { name: "Retry" }).waitFor()
      const sent = creates.length
      await cancelOf(page).click()
      await page.waitForURL(/\/servers$/)
      assert.equal(await page.getByRole("alertdialog").count(), 0, "nothing typed, set or ticked: no question")
      await until(async () => (await toast(page, "timed out").count()) === 0, "Cancel takes the Retry")
      await page.clock.fastForward(31_000)
      assert.equal(creates.length, sent, "nothing sent after")
    } finally {
      await close()
    }
  })

  test("17. a draft's rule with no condition holds no server at once, its preview unread: the Selection chip's × dims every row while ticks remain", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.press("Enter")
      for (const [act, why, lit] of [[() => page.getByRole("button", { name: "Remove Selection filter" }).click(), "the Selection chip's ×", false]]) {
        await boxOf(page, "Paris").click()
        await boxOf(page, "Amsterdam").click()
        await page.getByText("2 servers", { exact: true }).waitFor()
        let release
        const held = new Promise((done) => { release = done })
        await page.route("**/api/groups/preview", async (route) => { await held; await route.continue().catch(() => {}) })
        await act()
        await page.getByRole("group", { name: "Selection filter" }).waitFor({ state: "detached" })
        await page.waitForTimeout(400)
        assert.equal(await page.getByText("0 servers", { exact: true }).count(), 1, `${why}: no server, with no read`)
        for (const name of ["Paris", "Amsterdam", "Frankfurt"]) assert.equal(await dimmed(page, name), !lit, `${why}: ${name} ${lit ? "lit" : "dimmed"}`)
        release()
        await page.unroute("**/api/groups/preview")
        if (!lit) {
          for (const name of ["Paris", "Amsterdam"]) await boxOf(page, name).click()
          await until(async () => !(await tickedOf(page, "Paris")) && !(await tickedOf(page, "Amsterdam")), "unticked for the next round")
        }
      }
    } finally {
      await close()
    }
  })

  test("17. a draft's Save turns on with a first tick, which sets Selection is Selected, and sends the name and its ticks in one create that opens the group holding them", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.type("Picked")
      await page.keyboard.press("Enter")
      assert.ok(await createButton(page).isDisabled())
      await boxOf(page, "Paris").click()
      await page.getByRole("group", { name: "Selection filter" }).waitFor()
      await until(async () => !(await dimmed(page, "Paris")) && (await dimmed(page, "Amsterdam")), "Paris in, Amsterdam out")
      await boxOf(page, "Paris").click()
      await until(async () => await createButton(page).isDisabled(), "Save off once nothing is ticked")
      await boxOf(page, "Paris").click()
      await boxOf(page, "Amsterdam").click()
      await page.getByText("2 servers", { exact: true }).waitFor()
      assert.ok(await createButton(page).isEnabled())
      await createButton(page).click()
      await page.waitForURL(STORED_GROUP)
      const [put] = groupPuts()
      assert.equal(groupPuts().length, 1, "one write")
      assert.equal(put.ifNoneMatch, "*", "a create")
      const id = new URL(page.url()).pathname.split("/").at(-1)
      const stored = daemon.group(id)
      assert.deepEqual([stored.name, stored.members.box, stored.ticked, stored.resolved.toSorted()], ["Picked", "ticked", ["l-ams", "l-par"], ["l-ams", "l-par"]])
      await nav(page).getByRole("link", { name: /Picked/ }).getByText("2", { exact: true }).waitFor()
      assert.ok(await tickedOf(page, "Paris") && (await tickedOf(page, "Amsterdam")), "the group's tab has its ticks")
      assert.equal(await add(page).getAttribute("aria-current"), null, "Add is not a current-page entry")
    } finally {
      await close()
    }
  })

  /** A draft back to fresh: no chip, no box ticked, "0 servers", Save off, and no row dimmed. */
  async function fresh(page, why) {
    await page.getByRole("group", { name: "Selection filter" }).waitFor({ state: "detached" })
    assert.deepEqual((await tableOf(page)).chips, [], `${why}: no chip`)
    assert.equal(await page.locator("tbody").getByRole("checkbox", { checked: true }).count(), 0, `${why}: no box ticked`)
    await page.getByText("0 servers", { exact: true }).waitFor()
    assert.ok(await createButton(page).isDisabled(), `${why}: Save off`)
    for (const name of ["Paris", "Amsterdam", "Frankfurt"]) assert.equal(await dimmed(page, name), false, `${why}: ${name} not dimmed`)
  }

  test("17. a fresh draft dims no row; its first tick sets Selection is Selected, a change or a clear of that filter leaves every box as it was, and unticking the last box removes the chip a tick set", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.press("Enter")
      await fresh(page, "a fresh draft")
      await boxOf(page, "Paris").click()
      await boxOf(page, "Amsterdam").click()
      await page.getByText("2 servers", { exact: true }).waitFor()
      assert.equal(await page.getByRole("group", { name: "Selection filter" }).count(), 1, "the first tick set the chip")
      assert.ok(await dimmed(page, "Frankfurt"), "once a box is ticked, a row outside is dimmed")
      const both = async () => [await tickedOf(page, "Paris"), await tickedOf(page, "Amsterdam"), await tickedOf(page, "Frankfurt")]
      const box = await openFilter(page, "Selection")
      await box.getByRole("radio", { name: /^Not selected/ }).click()
      await page.keyboard.press("Escape")
      await page.getByRole("button", { name: "Edit Selection filter, Not selected", exact: true }).waitFor()
      assert.deepEqual(await both(), [true, true, false], "a change of Selection leaves every box as it was")
      await page.getByRole("button", { name: "Remove Selection filter" }).click()
      await page.getByRole("group", { name: "Selection filter" }).waitFor({ state: "detached" })
      assert.deepEqual(await both(), [true, true, false], "its × leaves every box as it was")
      await page.getByText("0 servers", { exact: true }).waitFor()
      assert.ok(await createButton(page).isDisabled(), "ticks with no condition hold no server")
      for (const name of ["Paris", "Frankfurt"]) assert.ok(await dimmed(page, name), `ticks with no condition: ${name} dimmed, as a stored group's are`)
      await boxOf(page, "Frankfurt").click()
      await until(async () => await tickedOf(page, "Frankfurt"), "Frankfurt ticked")
      assert.equal(await page.getByRole("group", { name: "Selection filter" }).count(), 0, "a later tick sets no chip the owner cleared")
      for (const name of ["Paris", "Amsterdam", "Frankfurt"]) await boxOf(page, name).click()
      await fresh(page, "every box unticked")
      await boxOf(page, "Paris").click()
      await page.getByRole("group", { name: "Selection filter" }).waitFor()
      assert.ok(await createButton(page).isEnabled(), "the next first tick sets the chip again")
      await boxOf(page, "Paris").click()
      await fresh(page, "the last box unticked")
    } finally {
      await close()
    }
  })

  test("17. on a draft, a Selection is Selected set in Filter stays when the last box is unticked, and its × keeps the ticks", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.press("Enter")
      await (await openFilter(page, "Selection")).getByRole("radio", { name: /^Selected/ }).click()
      await page.keyboard.press("Escape")
      await boxOf(page, "Paris").click()
      await page.getByText("1 server", { exact: true }).waitFor()
      await boxOf(page, "Paris").click()
      await page.getByText("0 servers", { exact: true }).waitFor()
      assert.equal(await page.getByRole("group", { name: "Selection filter" }).count(), 1, "the chip set in Filter stays")
      await boxOf(page, "Paris").click()
      await page.getByRole("button", { name: "Remove Selection filter" }).click()
      await page.getByRole("group", { name: "Selection filter" }).waitFor({ state: "detached" })
      assert.ok(await tickedOf(page, "Paris"), "its × keeps the tick")
    } finally {
      await close()
    }
  })

  test("17. at 390 px a draft's first tick, which sets the chip, leaves every row where it was", async () => {
    const { page, close } = await open("servers", { width: 390 })
    try {
      await page.getByRole("button", { name: "Menu" }).click()
      await draftGroup(page)
      await page.keyboard.press("Enter")
      const top = async () => (await rowOf(page, "Amsterdam").boundingBox()).y
      const before = await top()
      await boxOf(page, "Amsterdam").click()
      await page.getByRole("group", { name: "Selection filter" }).waitFor()
      assert.equal(await top(), before, "the row under the finger stays")
    } finally {
      await close()
    }
  })

  test("17. a draft's rule turns Save on with how many servers it holds now, none included, and saves with no tick", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.press("Enter")
      await page.getByText("0 servers", { exact: true }).waitFor()
      assert.ok(await createButton(page).isDisabled(), "no rule yet")
      await openFilter(page, "Name")
      await textChip(page, "Name matches").fill("nowhere")
      await page.keyboard.press("Escape")
      await until(async () => await createButton(page).isEnabled(), "Save on for a rule")
      assert.equal(await page.getByText("0 servers", { exact: true }).count(), 1, "a rule that holds none today says so, and can still be saved")
      await page.getByRole("button", { name: /^Remove Name/ }).click()
      await (await openFilter(page, "Country")).getByRole("option", { name: /^Netherlands/ }).click()
      await page.keyboard.press("Escape")
      await page.getByText("1 server", { exact: true }).waitFor()
      await createButton(page).click()
      await page.waitForURL(STORED_GROUP)
      const stored = daemon.group(new URL(page.url()).pathname.split("/").at(-1))
      assert.deepEqual([stored.name, stored.members.countries.values, stored.members.box, stored.ticked, stored.resolved], ["New group", ["NL"], null, [], ["l-ams"]])
    } finally {
      await close()
    }
  })

  test("17. a draft's buttons are Create and Cancel; Cancel on a set and ticked draft asks, the question's Keep editing keeps it all, and its Discard leaves for where Add was pressed", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.type("Fast EU")
      await page.keyboard.press("Enter")
      assert.equal(await saveBar(page).innerText(), "Cancel\nCreate", "Cancel beside Create from the start")
      await (await openFilter(page, "Country")).getByRole("option", { name: /^Netherlands/ }).click()
      await page.keyboard.press("Escape")
      await boxOf(page, "Paris").click()
      await until(async () => await tickedOf(page, "Paris"), "a tick")
      await cancelOf(page).click()
      const ask = page.getByRole("alertdialog")
      await ask.getByRole("heading", { name: "Discard changes?" }).waitFor()
      await ask.getByRole("button", { name: "Keep editing" }).click()
      await ask.waitFor({ state: "detached" })
      assert.equal(new URL(page.url()).pathname, BASE + "groups/new", "the question's Keep editing stays on the draft")
      assert.equal(await tickedOf(page, "Paris"), true, "with its tick")
      assert.equal(await page.getByRole("group", { name: "Country filter" }).count(), 1, "and its filter")
      await cancelOf(page).click()
      await ask.getByRole("button", { name: "Discard" }).click()
      await page.waitForURL(/\/servers$/)
      assert.deepEqual(groupPuts(), [], "nothing is stored")
    } finally {
      await close()
    }
  })

  test("17. a draft renamed back to the name it opened with leaves by Cancel at once, and one opened from an address of its own Cancels to All servers", async () => {
    const { page, close } = await open("groups/new")
    try {
      await page.getByLabel(/^Name of New group/).fill("Fast EU")
      await page.keyboard.press("Enter")
      await page.getByRole("button", { name: "Rename Fast EU" }).click()
      await page.getByLabel("Name of Fast EU").fill("New group")
      await page.keyboard.press("Enter")
      await page.getByRole("button", { name: "Rename New group" }).waitFor()
      await cancelOf(page).click()
      await page.waitForURL(/\/servers$/)
      assert.equal(await page.getByRole("alertdialog").count(), 0, "nothing typed, set or ticked: no question")
    } finally {
      await close()
    }
  })

  test("17. leaving an untouched draft goes at once; leaving a typed or ticked one asks first, Keep editing keeps it and Discard drops it", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.press("Enter")
      await nav(page).getByRole("link", { name: "Events" }).click()
      await page.waitForURL(/\/events$/)
      assert.equal(await page.getByRole("alertdialog").count(), 0, "nothing typed or ticked: no question")
      for (const touch of [async () => { await page.keyboard.type("Mine"); await page.keyboard.press("Enter") }, () => boxOf(page, "Paris").click()]) {
        await draftGroup(page)
        await touch()
        await nav(page).getByRole("link", { name: "Events" }).click()
        const ask = page.getByRole("alertdialog")
        await ask.getByRole("heading", { name: "Discard changes?" }).waitFor()
        await ask.getByRole("button", { name: "Keep editing" }).click()
        await ask.waitFor({ state: "detached" })
        assert.equal(new URL(page.url()).pathname, BASE + "groups/new", "Keep editing stays")
        await nav(page).getByRole("link", { name: "Events" }).click()
        await ask.getByRole("button", { name: "Discard" }).click()
        await page.waitForURL(/\/events$/)
        await page.goBack()
        await page.waitForURL(/\/groups\/new$/)
        await page.locator("[data-slot=group-heading]").waitFor()
        assert.equal(await page.getByRole("heading", { name: "Mine" }).count(), 0, "the draft left with the page")
        assert.equal(await tickedOf(page, "Paris"), false, "the draft left with the page")
        await nav(page).getByRole("link", { name: "Events" }).click()
        await page.waitForURL(/\/events$/)
      }
      assert.deepEqual(groupPuts(), [])
    } finally {
      await close()
    }
  })

  test("17. nothing of a draft survives a reload", async () => {
    const { page, close } = await open("servers")
    try {
      await draftGroup(page)
      await page.keyboard.type("Mine")
      await page.keyboard.press("Enter")
      await boxOf(page, "Paris").click()
      await page.reload()
      await page.getByLabel("Name of New group").waitFor()
      assert.equal(await tickedOf(page, "Paris"), false)
      assert.ok(await createButton(page).isDisabled())
      assert.deepEqual(groupPuts(), [])
    } finally {
      await close()
    }
  })

  /** The table's top edge and the left edge of each header in sight. */
  const tableEdges = (page) => page.getByRole("table", { name: "Servers" }).evaluate((t) => ({
    top: t.getBoundingClientRect().top, columns: [...t.querySelectorAll("thead th")].filter((th) => th.offsetWidth > 0).map((th) => th.getBoundingClientRect().left),
  }))

  test("17. a new group's table keeps its top edge and its columns' left edges through the first filter and the first box ticked, with no line above it, at 1280 px", async () => {
    daemon.addAcme()
    for (const width of [1280]) {
      for (const first of ["filter", "pick"]) {
        const { page, close } = await open("servers")
        try {
          await addMenu(page, "Group")
          await page.getByLabel("Name of New group").waitFor()
          await page.setViewportSize({ width, height: 900 })
          await rowOf(page, "Amsterdam").waitFor()
          assert.doesNotMatch(await page.locator("main").innerText(), /No members/, `${width} px: no line says the group is empty`)
          const before = await tableEdges(page)
          const filter = async () => {
            await openFilter(page, "Source")
            await page.getByRole("dialog").getByRole("option", { name: /Acme/ }).click()
            await page.keyboard.press("Escape")
            await page.getByRole("group", { name: "Source filter" }).waitFor()
            await page.waitForTimeout(300)
          }
          const pick = async () => {
            await boxOf(page, "Amsterdam").click()
            await until(async () => tickedOf(page, "Amsterdam"), "Amsterdam ticked")
          }
          for (const [what, step] of first === "filter" ? [["the first filter", filter], ["the first box ticked", pick]] : [["the first box ticked", pick], ["the first filter", filter]]) {
            await step()
            await page.waitForTimeout(200)
            assert.deepEqual(await tableEdges(page), before, `${width} px, ${first} first: the table stays put through ${what}`)
          }
        } finally {
          await close()
        }
      }
    }
  })

  test("17. a new group previews through Go, stores nothing until Save, and saves its name and rule in one create under a fresh id", async () => {
    const { page, close } = await open("servers")
    try {
      await addMenu(page, "Group")
      const name = page.getByRole("textbox", { name: /^Name of / })
      await page.getByLabel("Name of New group").waitFor()
      await name.fill("Mine")
      await name.press("Enter")
      await page.getByRole("heading", { name: "Mine" }).waitFor()
      await openFilter(page, "Source")
      await page.getByRole("option", { name: /Aurora/ }).click()
      await page.keyboard.press("Escape")
      await page.getByRole("dialog").waitFor({ state: "detached" })
      await openFilter(page, "Country")
      await page.getByRole("option", { name: /Germany/ }).click()
      await page.keyboard.press("Escape")
      await page.getByRole("dialog").waitFor({ state: "detached" })
      await openFilter(page, "Name")
      await textChip(page, "Name matches").fill("(")
      const reason = page.getByRole("dialog").locator("[data-slot=field-error]")
      await until(async () => (await reason.count()) === 1 && (await reason.innerText()) === "Missing closing )", "Go's cause under the pattern")
      assert.equal(await createButton(page).isDisabled(), true, "Save disabled while a filter is refused")
      assert.equal(await saveBar(page).innerText(), "Cancel\nCreate", "nothing beside Create")
      assert.equal(await page.getByText(/^\d+ servers?$/).count(), 0, "no count without its preview")
      await textChip(page, "Name matches").fill("")
      await until(async () => (await reason.count()) === 0, "the preview to recover")
      await page.keyboard.press("Escape")
      assert.ok(daemon.log().some((r) => r.method === "POST" && r.path === BASE + "api/groups/preview"), "Go previewed the rule")
      assert.deepEqual(daemon.log().filter((r) => r.method === "PUT" && r.path.includes("api/groups/")), [], "nothing stored before Save")
      await createButton(page).click()
      await page.waitForURL(STORED_GROUP)
      const puts = daemon.log().filter((r) => r.method === "PUT" && r.path.includes("api/groups/"))
      assert.equal(puts.length, 1, "one write")
      const [put] = puts
      assert.equal(put.ifNoneMatch, "*")
      assert.notEqual(put.path, BASE + "api/groups/all-aurora")
      assert.equal(new URL(page.url()).pathname, put.path.replace("api/", ""), "the group's own address")
      assert.deepEqual(JSON.parse(put.body), { name: "Mine", members: rule(["aurora"], ["DE"]), ticked: [] })
      await page.locator("[data-slot=group-heading]").getByRole("heading", { name: "Mine" }).waitFor()
    } finally {
      await close()
    }
  })
})

describe("a group's ticks", () => {
  test("17. a group's tab starts with a box per server and All servers and a source's tab with the dot, at 360 and 1280 px, and no filter is Picked", async () => {
    seedGroups()
    for (const width of [360, 1280]) {
      for (const tab of ["servers", "groups/mine", "groups/all-aurora", "sources/aurora"]) {
        const { page, close } = await open(tab, { width })
        try {
          await page.locator("tbody tr").first().waitFor()
          if (tab === "groups/mine") await showOthers(page)
          await rowOf(page, "Paris").waitFor()
          const group = tab.startsWith("groups/")
          assert.equal(await page.locator("tbody").getByRole("checkbox").count(), group ? 3 : 0, `${tab} at ${width} px: ${group ? "a box per server" : "no box"}`)
          const first = await page.locator("thead th").first().innerText()
          assert.equal(first.trim(), group ? "Selection" : "Status", `${tab} at ${width} px: the first column`)
          if (tab === "sources/aurora") continue
          await page.getByRole("button", { name: "Filter", exact: true }).click()
          const radios = await page.getByRole("dialog").locator('[aria-label="Filter"]').getByRole("radio").allInnerTexts()
          assert.deepEqual(radios.map((r) => r.trim()), group ? ["Selection", "Country", "Name", "Source", "Protocol"] : ["Status", "Country", "Name", "Source", "Protocol"], `${tab} at ${width} px: the filters, in the columns' order`)
        } finally {
          await close()
        }
      }
    }
  })

  test("17. membership and filters preview together, keep their rows in place and reach the daemon in a single Save", async () => {
    daemon.set({ groups: new Map([["eu", groupView("eu", 1, { name: "Europe", members: rule([], ["DE", "NL"]) })]]) })
    const { page, close } = await open("groups/eu")
    try {
      await rowOf(page, "Amsterdam").waitFor()
      const looks = () => page.locator("tbody tr").evaluateAll((trs, outside) => Object.fromEntries(trs.map((tr) => {
        const box = tr.querySelector("[role=checkbox]")
        const [boxCell, last] = [tr.cells[0], tr.cells[tr.cells.length - 1]].map((td) => (td.className.includes(outside) ? "dim" : "lit"))
        return [box.ariaLabel.replace("Select ", ""), `${box.ariaChecked} ${boxCell}/${last}`]
      })), OUTSIDE)
      const order = async () => (await tableOf(page)).rows.map((r) => r.slice(2))
      await showOthers(page)
      const before = await order()
      assert.deepEqual(await looks(), { Frankfurt: "false lit/lit", Amsterdam: "false lit/lit", Paris: "false lit/dim" })
      await boxOf(page, "Frankfurt").click()
      assert.deepEqual(daemon.group("eu").ticked, [], "the selection is still local")
      await boxOf(page, "Paris").click()
      assert.deepEqual(daemon.group("eu").ticked, [], "the selection is still local")
      assert.deepEqual(await looks(), { Frankfurt: "true lit/lit", Amsterdam: "false lit/lit", Paris: "true lit/dim" }, "ticks change no lit row")
      await saveBar(page).waitFor()
      assert.equal(requests("PUT", "api/groups/eu").length, 0)
      assert.equal((await tableOf(page)).count, "2 servers", "nor the count")
      assert.equal(daemon.group("eu").revision, 1, "a tick keeps the rule's revision")

      const dialog = await openFilter(page, "Selection")
      await dialog.getByRole("radio", { name: /^Selected/ }).click()
      await page.keyboard.press("Escape")
      await until(async () => (await looks()).Amsterdam === "false lit/dim", "Selected dims the unticked row")
      assert.deepEqual(await looks(), { Frankfurt: "true lit/lit", Amsterdam: "false lit/dim", Paris: "true lit/dim" }, "the ticked row the rule leaves out stays dimmed")
      await saveBar(page).waitFor()
      assert.equal((await tableOf(page)).count, "1 server")
      assert.deepEqual(await order(), before, "neither a tick nor an unsaved filter moves a row")
      await saveButton(page).click()
      await saveBar(page).waitFor({ state: "hidden" })
      const writes = requests("PUT", "api/groups/eu")
      assert.equal(writes.length, 1)
      const sent = JSON.parse(writes[0].body)
      assert.deepEqual([sent.ticked, sent.members.box, daemon.group("eu").revision], [["l-fra", "l-par"], "ticked", 2])
      assert.deepEqual([daemon.group("eu").members.box, daemon.group("eu").resolved], ["ticked", ["l-fra"]], "the ticked servers the other conditions match")

      const box = await openFilter(page, "Selection")
      await box.getByRole("radio", { name: /^Not selected/ }).click()
      await page.keyboard.press("Escape")
      await until(async () => (await looks()).Frankfurt === "true lit/dim" && (await looks()).Amsterdam === "false lit/lit", "Not selected lights the unticked row")
      await saveButton(page).click()
      await saveBar(page).waitFor({ state: "hidden" })
      assert.deepEqual([daemon.group("eu").members.box, daemon.group("eu").resolved], ["unticked", ["l-ams"]], "the unticked ones")
      await until(async () => (await order())[0] === "Amsterdam", "a saved rule places its members first")
      const saved = await order()

      await boxOf(page, "Amsterdam").click()
      await until(async () => (await looks()).Amsterdam === "true lit/dim", "under a box condition a tick changes who is in at once")
      await saveBar(page).waitFor()
      assert.deepEqual(daemon.group("eu").resolved, ["l-ams"], "the live membership is unchanged until Save")
      await page.waitForTimeout(300)
      assert.deepEqual(await order(), saved, "a tick that changes who is in moves no row")
    } finally {
      await close()
    }
  })

  test("17. a tick stays across a reload and a refresh of its source, a new server comes in unticked, and an untick waits for Save", async () => {
    daemon.set({ groups: new Map([["all", groupView("all", 1, { name: "All Aurora", members: rule(["aurora"], [], "unticked"), ticked: ["l-fra"] })]]) })
    const { page, close } = await open("groups/all")
    try {
      await rowOf(page, "Frankfurt").waitFor()
      await until(async () => (await tickedOf(page, "Frankfurt")) && (await dimmed(page, "Frankfurt")), "the stored tick, and Not selected leaves it out")
      await page.reload()
      await rowOf(page, "Frankfurt").waitFor()
      await until(async () => (await tickedOf(page, "Frankfurt")) && (await dimmed(page, "Frankfurt")), "the same after a reload")
      daemon.refreshDocument("aurora", { addServer: server("l-ber", "Berlin", "DE", 12) })
      await rowOf(page, "Berlin").waitFor()
      await until(async () => !(await tickedOf(page, "Berlin")) && !(await dimmed(page, "Berlin")), "the refresh's new server is unticked, so in")
      assert.ok(await tickedOf(page, "Frankfurt"), "and the ticked one stays ticked")
      await boxOf(page, "Frankfurt").click()
      await until(async () => !(await tickedOf(page, "Frankfurt")) && !(await dimmed(page, "Frankfurt")), "an untick puts it back")
      assert.deepEqual(daemon.group("all").ticked, ["l-fra"])
      await saveButton(page).click()
      await saveBar(page).waitFor({ state: "hidden" })
      assert.deepEqual(daemon.group("all").ticked, [])
    } finally {
      await close()
    }
  })

  /** The state of one server in each Save of the group. */
  const tickRequests = (group, server) => requests("PUT", `api/groups/${group}`).map((r) => ({ ticked: JSON.parse(r.body).ticked.includes(server), status: r.status }))
  /** A box as it looks: ticked, closed to clicks, busy, and its strength. */
  const boxLooks = (page, name) => boxOf(page, name).evaluate((el) => [el.ariaChecked, el.ariaDisabled, el.ariaBusy, getComputedStyle(el).opacity].map(String).join(" "))
  const SETTLED_TICKED = "true null null 1"
  const SETTLED_UNTICKED = "false null null 1"
  const BUSY_TICKED = "true true true 0.5"
  const tickedGroup = () => daemon.set({ groups: new Map([["all", groupView("all", 1, { name: "All Aurora", members: rule(["aurora"], [], "ticked") })]]) })
  /** Intercept each attempt at saving the group and record its key. */
  const holdSave = async (page, hold) => {
    let release
    const held = new Promise((r) => { release = r })
    const keys = []
    await page.route("**/api/groups/all", async (r) => {
      keys.push(r.request().headers()["idempotency-key"])
      await hold(keys.length, r, held)
    })
    return { keys, release }
  }

  test("17. a tick the daemon stored stays ticked and lit, busy at half strength, while every read of the state after it fails, and settles when one lands", async () => {
    tickedGroup()
    const { page, close } = await open("groups/all", { clock: true })
    try {
      await rowOf(page, "Amsterdam").waitFor()
      await until(async () => dimmed(page, "Amsterdam"), "Selection is Selected leaves the unticked server out")
      let failed = 0
      await page.route("**/api/state", (r) => { failed++; return r.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ kind: "unavailable", reason: "unavailable", message: "State busy." }) }) })
      await boxOf(page, "Amsterdam").click()
      await saveButton(page).click()
      await until(() => daemon.group("all").ticked.includes("l-ams"), "the tick stored")
      await until(() => failed > 0, "a read of the state after it, failing")
      await page.waitForTimeout(1500)
      assert.equal(await boxLooks(page, "Amsterdam"), BUSY_TICKED, "the click shown, busy, since no read has confirmed it")
      assert.ok(!(await dimmed(page, "Amsterdam")), "and so in")
      assert.equal(await toast(page, "").count(), 0, "with nothing to say")
      await page.unroute("**/api/state")
      await page.clock.fastForward(10_000)
      await until(async () => (await boxLooks(page, "Amsterdam")) === SETTLED_TICKED, "a read that lands settles the box on what it says")
      assert.ok(!(await dimmed(page, "Amsterdam")))
    } finally {
      await close()
    }
  })

  test("17. a click on a busy box cannot change the selection while the group is being saved", async () => {
    tickedGroup()
    const { page, close } = await open("groups/all")
    try {
      await rowOf(page, "Amsterdam").waitFor()
      const { release } = await holdSave(page, async (n, r, held) => { if (n === 1) await held; await r.continue() })
      await boxOf(page, "Amsterdam").click()
      await saveButton(page).click()
      for (let i = 0; i < 2; i++) await boxOf(page, "Amsterdam").click({ force: true })
      assert.equal(await boxLooks(page, "Amsterdam"), "true true null 1", "the first click shown, closed to clicks")
      release()
      await until(async () => (await boxLooks(page, "Amsterdam")) === SETTLED_TICKED, "the answer and the read after it settle the box")
      assert.deepEqual(tickRequests("all", "l-ams").map((r) => r.ticked), [true], "the clicks on the busy box sent nothing")
      await boxOf(page, "Amsterdam").click()
      await saveButton(page).click()
      await until(() => daemon.group("all").ticked.length === 0, "a click on the settled box unticks")
      assert.deepEqual(tickRequests("all", "l-ams").map((r) => r.ticked), [true, false])
      await until(async () => (await boxLooks(page, "Amsterdam")) === SETTLED_UNTICKED, "and settles")
    } finally {
      await close()
    }
  })

  test("17. a click on a box busy in one tab sends nothing, and the box settles on what the daemon holds after another tab's untick", async () => {
    tickedGroup()
    const a = await open("groups/all")
    const b = await open("groups/all")
    try {
      await rowOf(a.page, "Amsterdam").waitFor()
      await rowOf(b.page, "Amsterdam").waitFor()
      const { release } = await holdSave(a.page, async (n, r, held) => { const response = await r.fetch(); await held; await r.fulfill({ response }).catch(() => {}) })
      await boxOf(a.page, "Amsterdam").click()
      await saveButton(a.page).click()
      await until(() => daemon.group("all").ticked.includes("l-ams"), "A's tick stored, its answer held")
      await boxOf(a.page, "Amsterdam").click({ force: true })
      assert.ok(await tickedOf(a.page, "Amsterdam"), "A's untick on its busy box is not taken")
      await until(async () => tickedOf(b.page, "Amsterdam"), "B sees the tick")
      await boxOf(b.page, "Amsterdam").click()
      await saveButton(b.page).click()
      await until(() => daemon.group("all").ticked.length === 0, "B's untick stored")
      await boxOf(a.page, "Amsterdam").click({ force: true })
      assert.ok(await tickedOf(a.page, "Amsterdam"), "A's busy box took neither click")
      /* Ticked and closed to clicks, however long the steps took: past a second it is also busy, as the next test has it. */
      assert.equal((await boxLooks(a.page, "Amsterdam")).split(" ").slice(0, 2).join(" "), "true true", "A shows its click, closed to clicks")
      release()
      await until(async () => (await boxLooks(a.page, "Amsterdam")) === SETTLED_UNTICKED, "A's box settles on what the daemon holds")
      /* Past a second unanswered A's tick goes again under its key, which the daemon answers from its record and doesn't apply. */
      const applied = requests("PUT", "api/groups/all").filter((r) => !r.replayed).map((r) => JSON.parse(r.body).ticked.includes("l-ams"))
      assert.deepEqual(applied, [true, false], "A's tick and B's untick, and nothing more")
      await boxOf(a.page, "Amsterdam").click()
      await saveButton(a.page).click()
      await until(() => daemon.group("all").ticked.includes("l-ams"), "a click on A's settled box ticks")
    } finally {
      await a.close()
      await b.close()
    }
  })

  test("17. a box still busy when its tab is left is busy and closed to clicks when the tab is come back to, and its one writer settles it", async () => {
    tickedGroup()
    const { page, close } = await open("groups/all", { clock: true })
    try {
      await rowOf(page, "Amsterdam").waitFor()
      const { keys, release } = await holdSave(page, async (n, r, held) => { if (n <= 2) await held; await r.continue().catch(() => {}) })
      await boxOf(page, "Amsterdam").click()
      await saveButton(page).click()
      await until(async () => (await boxOf(page, "Amsterdam").getAttribute("aria-busy")) === "true", "busy a second")
      await nav(page).getByRole("link", { name: /All servers/ }).click()
      await boxOf(page, "Amsterdam").waitFor({ state: "hidden" })
      await nav(page).getByRole("link", { name: /All Aurora/ }).click()
      await rowOf(page, "Amsterdam").waitFor()
      assert.equal(await boxOf(page, "Amsterdam").getAttribute("aria-busy"), "true", "still busy on the way back")
      assert.equal(await boxLooks(page, "Amsterdam"), BUSY_TICKED)
      await boxOf(page, "Amsterdam").click({ force: true })
      await boxOf(page, "Amsterdam").click({ force: true })
      assert.deepEqual([...new Set(keys)], [keys[0]], "the clicks on it sent nothing new: only its own resends, under its key")
      release()
      await until(async () => (await boxLooks(page, "Amsterdam")) === SETTLED_TICKED, "its one writer's tick settles it")
      const ticks = keys.length
      assert.deepEqual([...new Set(keys)], [keys[0]], "under its key")
      await boxOf(page, "Amsterdam").click()
      await saveButton(page).click()
      await until(async () => (await boxLooks(page, "Amsterdam")) === SETTLED_UNTICKED, "an untick settles")
      await page.clock.fastForward(30_000)
      await page.waitForTimeout(500)
      assert.deepEqual([daemon.group("all").ticked, keys.length], [[], ticks + 1], "and no old writer reverses it")
    } finally {
      await close()
    }
  })

  test("one group Save holds the whole selection and retries the same body and key after a 503 and a dropped response", async () => {
    tickedGroup()
    const { page, close } = await open("groups/all")
    try {
      await rowOf(page, "Amsterdam").waitFor()
      const bodies = []
      const { keys, release } = await holdSave(page, async (n, r, held) => {
        bodies.push(r.request().postData())
        if (n === 1) return r.fulfill({ status: 503, body: "Busy" })
        if (n === 2) return r.abort("connectionreset")
        await held
        await r.continue().catch(() => {})
      })
      await boxOf(page, "Paris").click()
      await boxOf(page, "Amsterdam").click()
      assert.equal(keys.length, 0)
      await saveButton(page).click()
      await until(async () => (await boxLooks(page, "Amsterdam")) === BUSY_TICKED && (await boxLooks(page, "Paris")) === BUSY_TICKED, "both busy after the failure")
      assert.deepEqual(daemon.group("all").ticked, [])
      release()
      await saveBar(page).waitFor({ state: "hidden" })
      assert.deepEqual(daemon.group("all").ticked, ["l-ams", "l-par"])
      assert.equal(daemon.group("all").revision, 2)
      assert.ok(keys.length >= 3 && keys[0] && keys.every((key) => key === keys[0]))
      assert.equal(new Set(bodies).size, 1)
      assert.equal(await toast(page, "").count(), 0)
    } finally {
      await close()
    }
  })

  test("Retry keeps a later untick, even when it restores the pre-Save selection", async () => {
    tickedGroup()
    const { page, close } = await open("groups/all", { clock: true })
    try {
      let down = true
      const { keys } = await holdSave(page, async (_, r) => down ? r.abort() : r.continue())
      await boxOf(page, "Amsterdam").click()
      await saveButton(page).click()
      await page.clock.fastForward(31_000)
      const bar = page.locator("[data-slot=draft-bar]")
      await bar.getByText("Request timed out", { exact: true }).waitFor()
      await until(() => boxOf(page, "Amsterdam").isEnabled(), "the read settles")
      await boxOf(page, "Amsterdam").click()
      assert.equal(await tickedOf(page, "Amsterdam"), false)
      down = false
      await bar.getByRole("button", { name: "Retry" }).click()
      await until(() => daemon.group("all").ticked.includes("l-ams"), "the original Save lands")
      await until(() => saveButton(page).isEnabled(), "the new draft can be saved")
      assert.ok(keys.length > 1 && keys[0] && keys.every((key) => key === keys[0]))
      assert.equal(await tickedOf(page, "Amsterdam"), false)
      await saveButton(page).click()
      await saveBar(page).waitFor({ state: "hidden" })
      assert.deepEqual(daemon.group("all").ticked, [])
      assert.notEqual(keys.at(-1), keys[0])
    } finally { await close() }
  })

  test("a stale selection cannot silently replace another tab's membership", async () => {
    tickedGroup()
    const a = await open("groups/all")
    const b = await open("groups/all")
    try {
      await boxOf(a.page, "Amsterdam").click()
      await boxOf(b.page, "Paris").click()
      await saveButton(b.page).click()
      await saveBar(b.page).waitFor({ state: "hidden" })
      assert.deepEqual(daemon.group("all").ticked, ["l-par"])
      await until(() => requests("GET", "api/state").length >= 4, "both tabs reread the saved group")
      await saveButton(a.page).click()
      await until(() => requests("PUT", "api/groups/all").some((r) => r.status === 412), "the first draft keeps its original revision")
      assert.deepEqual(daemon.group("all").ticked, ["l-par"])
      await saveBar(a.page).waitFor()
      assert.ok(await tickedOf(a.page, "Amsterdam"), "the draft is kept on conflict")
      await saveBar(a.page).getByRole("button", { name: "Discard" }).click()
      await until(async () => (await tickedOf(a.page, "Paris")), "Discard reveals the current membership")
    } finally {
      await a.close()
      await b.close()
    }
  })

  test("17. a tick resent and refused at UniFi's login after its first attempt landed stays on what was sent while every read is refused, says session expired with Sign in, and settles on the daemon's tick", async () => {
    tickedGroup()
    const { page, context, close } = await open("groups/all", { clock: true })
    try {
      await rowOf(page, "Amsterdam").waitFor()
      const { keys } = await holdSave(page, async (n, r) => {
        if (n > 1) return r.fulfill({ status: 401, contentType: "text/html", body: "<html>Unauthorized</html>" })
        await r.fetch()
        await r.abort("connectionreset")
      })
      await page.route("**/api/state", (r) => r.fulfill({ status: 401, contentType: "text/html", body: "<html>Unauthorized</html>" }))
      await boxOf(page, "Amsterdam").click()
      await saveButton(page).click()
      await until(() => daemon.group("all").ticked.includes("l-ams"), "the first attempt stored the tick, its answer lost")
      const said = toast(page, "All Aurora")
      await said.waitFor()
      assert.equal((await said.innerText()).replace(/\s+/g, " ").trim(), "All Aurora session expired Sign in", "UniFi refused the resend")
      assert.ok(keys.length >= 2 && keys.every((key) => key === keys[0]), "the resend went under its key")
      await page.waitForTimeout(500)
      assert.equal(await boxLooks(page, "Amsterdam"), BUSY_TICKED, "the box keeps what was sent, which the daemon holds, while every read is refused")
      await page.unroute("**/api/state")
      await page.clock.fastForward(10_000)
      await until(async () => (await boxLooks(page, "Amsterdam")) === SETTLED_TICKED, "a read that lands settles it on the daemon's tick")
      const here = page.url()
      await context.route("**/login*", (r) => r.fulfill({ status: 200, contentType: "text/html", body: "<title>UniFi</title>" }))
      const [login] = await Promise.all([context.waitForEvent("page"), said.getByRole("button", { name: "Sign in" }).click()])
      await login.waitForURL("**/login")
      assert.equal(new URL(login.url()).search, "", "UniFi's login is told nothing of this page")
      assert.equal(page.url(), here, "Sign in opens UniFi's login in a new tab and leaves this page where it is")
    } finally {
      await close()
    }
  })

  test("17. going offline after a tick's yes leaves the box busy on what was sent, and it settles once the page is back online and a read lands", async () => {
    tickedGroup()
    const { page, context, close } = await open("groups/all", { clock: true })
    try {
      await rowOf(page, "Amsterdam").waitFor()
      let hanging = true
      await page.route("**/api/state", (r) => (hanging ? new Promise(() => {}) : r.continue().catch(() => {})))
      await boxOf(page, "Amsterdam").click()
      await saveButton(page).click()
      await until(() => tickRequests("all", "l-ams").some((r) => r.status === 200), "the tick answered yes")
      await context.setOffline(true)
      hanging = false
      await page.clock.fastForward(10_000)
      await page.waitForTimeout(1500)
      assert.equal(await boxLooks(page, "Amsterdam"), BUSY_TICKED, "offline, the box isn't settled on the view from before the tick")
      await context.setOffline(false)
      await page.clock.fastForward(10_000)
      await until(async () => (await boxLooks(page, "Amsterdam")) === SETTLED_TICKED, "back online, a read lands and settles it")
    } finally {
      await close()
    }
  })
})
