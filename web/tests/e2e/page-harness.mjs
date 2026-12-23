// What the page's browser checks share. `servePage` serves the built page from a fake daemon of the file's own, on a port the
// system picks, so files run side by side. Every answer on screen comes from the daemon, so the checks change what the daemon
// says and read what the page then says.
import assert from "node:assert/strict"
import { after, before, beforeEach } from "node:test"
import { chromium, webkit } from "playwright-core"
import { BASE, builtPage } from "./built-page.mjs"
import { groupView, server, startFakeDaemon, troubledSources } from "./fake-daemon.mjs"

export { BASE }
/** The file's browser and daemon, from its first check on. */
export let browser
export let daemon
/** WebKit, launched by the first check that runs in it. */
let webkitBrowser

/** Serves the page to every check of the file, each from a daemon just reset. `demo` serves the demo, whose daemon is its own. */
export function servePage({ demo = false } = {}) {
  let page
  before(async () => {
    page = await builtPage(demo)
    daemon = await startFakeDaemon({ dist: page.dist, base: BASE })
    browser = await chromium.launch({ channel: "chromium" })
  })
  after(async () => {
    await browser?.close()
    await webkitBrowser?.close()
    await daemon?.close()
    page?.remove()
  })
  beforeEach(() => daemon.reset())
}

/** Button focus on click varies by engine and platform. The engines also differ when content moves out from under the pointer. */
export const ENGINES = ["chromium", "webkit"]

/** Opens a page; `clock` installs a clock the test can run on, at the time it gives or now; `engine` is "chromium" or "webkit";
 * `noCheck` fails the check for a newer release the page makes as it loads. */
export async function open(path, { width = 1440, height = 900, theme = "dark", touch = false, clock = false, engine = "chromium", noCheck = false, locale = "en-US" } = {}) {
  const context = await (engine === "webkit" ? (webkitBrowser ??= await webkit.launch()) : browser).newContext({ viewport: { width, height }, colorScheme: theme, hasTouch: touch, locale })
  await context.addInitScript((t) => localStorage.setItem("theme", t), theme)
  if (clock) await context.clock.install(typeof clock === "number" ? { time: clock } : undefined)
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  if (noCheck) await page.route("**/api/update/check", (route) => route.abort())
  await page.goto(daemon.url + path)
  return { page, context, close: () => leave(page).finally(() => context.close()) }
}

/** Leaves the app. A page that holds a recording lets go of it on the way out, which the next check must not hear as its own. */
async function leave(page) {
  const held = daemon.recording()
  if (held === null || held.elsewhere || page.isClosed()) return
  await page.goto("about:blank")
  await until(() => daemon.recording() !== held, "the closing page's recording released")
}

export async function until(check, message, timeout = 10_000) {
  const end = Date.now() + timeout
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) assert.fail(`timed out waiting for ${message}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** A failed read's Retry with no read out. The state and the settings are asked for before the page is drawn: one that failed by then
 * is asked for once more as the page draws. */
export async function retryAtRest(scope) {
  const retry = scope.getByRole("button", { name: "Retry" })
  await scope.getByRole("button", { name: "Retry", disabled: false }).waitFor()
  return retry
}

/** Presses Create, Add or Save over a draft that can't be sent: it takes the press and sends nothing, and the keys go to `field`, the
 * first one marked, itself or by the group it leads. */
export async function pressOver(button, field) {
  const writes = () => daemon.log().filter((r) => r.method !== "GET").length
  const before = writes()
  await button.click()
  await until(() => field.evaluate((el) => el === document.activeElement && el.closest("[aria-invalid=true]") !== null), "the keys on the first field marked")
  assert.equal(writes(), before, "nothing sent")
}

/** The page's presses whose areas under a finger, `tap`'s 44px included, overlap, a row's own press under its links apart; the parts
 * of one bar, which abut, too; and what scrolls sideways. */
export const phoneFaults = (page, within = "main") => page.evaluate((within) => {
  const root = document.querySelector("[role=alertdialog]") ?? document.querySelector(within)
  const presses = [...root.querySelectorAll("button, a[href], input, [role=checkbox], [role=combobox]")]
    .filter((el) => el.dataset.slot !== "row-press" && el.closest("header, [data-slot=draft-bar]") === null && el.checkVisibility({ visibilityProperty: true }))
    .map((el) => {
      const b = el.getBoundingClientRect()
      const after = getComputedStyle(el, "::after")
      const at = { bar: el.closest("[data-slot=subnet-bar]"), name: el.getAttribute("aria-label") ?? el.textContent.trim(), l: b.left, r: b.right, t: b.top, b: b.bottom }
      if (after.position !== "absolute" || after.display === "none") return at
      const [w, h, left, middle] = [parseFloat(after.width), parseFloat(after.height), b.left + el.clientLeft + parseFloat(after.left), (b.top + b.bottom) / 2]
      return { ...at, l: Math.min(b.left, left), r: Math.max(b.right, left + w), t: Math.min(b.top, middle - h / 2), b: Math.max(b.bottom, middle + h / 2) }
    })
    .filter((p) => p.r - p.l > 2 && p.b - p.t > 2)
  const overlaps = presses.flatMap((a, i) => presses.slice(i + 1)
    .filter((b) => (a.bar === null || a.bar !== b.bar) && Math.min(a.r, b.r) - Math.max(a.l, b.l) > 0.6 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0.6).map((b) => `${a.name} × ${b.name}`))
  const sideways = [document.documentElement, ...document.querySelectorAll("*")]
    .filter((el) => (el === document.documentElement || /auto|scroll/.test(getComputedStyle(el).overflowX)) && el.clientWidth > 0 && el.scrollWidth > el.clientWidth)
    .map((el) => el.dataset.slot ?? el.tagName)
  return { overlaps, sideways }
}, within)

/** Runs each edit of a box of chips, the + of which keeps its place and size through all of them, and draws no line beside it. */
export async function plusKeeps(box, edits) {
  await box.scrollIntoViewIfNeeded()
  const look = () => box.evaluate(async (el) => {
    await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {})))
    const [frame, plus, button] = [el, el.querySelector("[data-part=matches] svg.lucide-plus"), el.querySelector("[data-part=matches]")].map((at) => at.getBoundingClientRect())
    return { x: plus.x - frame.x, y: plus.y - frame.y, width: plus.width, height: plus.height, right: frame.right - button.right, tall: frame.height, line: getComputedStyle(el.querySelector("[data-part=matches]")).borderLeftWidth }
  })
  const before = await look()
  assert.equal(before.line, "0px")
  const filled = []
  for (const [what, edit] of Object.entries(edits)) {
    await edit()
    filled.push(await box.locator("[data-chip]").count())
    assert.deepEqual(await look(), before, what)
  }
  assert.ok(filled.includes(1) && filled.at(-1) === 0, `through a chip and back: ${filled}`)
}

/** How `el` is drawn at rest and under the pointer, each once its colours settle. `hover` is Playwright's, as where on it to point. */
export async function underPointer(page, el, hover) {
  const drawn = async (over) => {
    const seen = await el.evaluate(async (e) => {
      const style = getComputedStyle(e)
      const look = () => [style.backgroundColor, style.color, style.borderTopColor, style.filter].join(" | ")
      look()
      await Promise.allSettled(e.getAnimations().map((a) => a.finished))
      return { over: e.matches(":hover"), look: look() }
    })
    assert.equal(seen.over, over, over ? "under the pointer" : "clear of the pointer")
    return seen.look
  }
  await page.mouse.move(0, 0)
  const rest = await drawn(false)
  await el.hover(hover)
  return { rest, hovered: await drawn(true) }
}

/** The card `trigger` opens under a resting mouse, once the last one is gone, and where the two stand. */
export async function hoverCard(page, trigger) {
  const card = page.locator("[role=tooltip]")
  await page.mouse.move(0, 0)
  await card.waitFor({ state: "detached" })
  await trigger.hover()
  await card.waitFor()
  const [at, box] = await Promise.all([trigger.boundingBox(), card.boundingBox()])
  return { card, at, box }
}

/** That a card stands 4px under what opened it, their left (`start`) or right (`end`) edges in line. */
export function assertUnder({ at, box }, align, what) {
  assert.ok(Math.abs(box.y - at.y - at.height - 4) <= 1, `${what}: 4px under, ${JSON.stringify({ at, box })}`)
  const off = align === "start" ? box.x - at.x : box.x + box.width - at.x - at.width
  assert.ok(Math.abs(off) <= 1, `${what}: ${align} edges in line, ${JSON.stringify({ at, box })}`)
}

/** That a card stands 4px to the right of `edge`, its top level with what opened it. */
export function assertRight({ at, box }, edge, what) {
  assert.ok(Math.abs(box.x - edge - 4) <= 1 && Math.abs(box.y - at.y) <= 1, `${what}: right of ${edge}, ${JSON.stringify({ at, box })}`)
}

/** The rows a menu draws highlighted, and the one its search names its active option, each by its value. */
export const highlightOf = (menu) => menu.locator("[cmdk-root]").evaluate((root) => {
  const id = root.querySelector("[cmdk-input]").getAttribute("aria-activedescendant")
  return {
    drawn: [...root.querySelectorAll('[cmdk-item][aria-selected="true"]')].map((row) => row.getAttribute("data-value")),
    named: id ? (document.getElementById(id)?.getAttribute("data-value") ?? `no element ${id}`) : null,
  }
})

/** Holds every animation the page runs now where it stands, so a menu that fades as it closes stays there, closed. */
export const freeze = (page) => page.evaluate(() => document.getAnimations().forEach((a) => a.pause()))

/** Lets every animation `freeze` held run on. */
export const thaw = (page) => page.evaluate(() => document.getAnimations().forEach((a) => { if (a.playState === "paused") a.play() }))

/** A menu closed and still fading, and a menu open. */
export const fading = (page) => page.locator('[data-slot=popover-content][data-state="closed"]').filter({ has: page.locator("[cmdk-list]") })

export const opened = (page) => page.locator('[data-slot=popover-content][data-state="open"]').filter({ has: page.locator("[cmdk-list]") })
export const toast = (page, text) => page.locator("[data-sonner-toast]").filter({ hasText: text })
export const requests = (method, path) => daemon.log().filter((r) => r.method === method && r.path === BASE + path)
export const board = (page) => page.getByRole("list", { name: "Connections", exact: true })
export const tile = (page, name) => board(page).getByRole("group", { name, exact: true })
export const addConnection = (page) => page.getByRole("button", { name: "Add connection", exact: true })
export const connectionKind = (page, name) => page.getByRole("menuitem", { name })
export async function chooseConnection(page, name) {
  await addConnection(page).click()
  await connectionKind(page, name).click()
}

export const newSlot = (page) => page.getByRole("dialog", { name: "New VPN Client", exact: true })

/** The slots a press of Add created: a create is a slot's PUT that names no stored revision. */
export const creates = () => daemon.log().filter((r) => r.method === "PUT" && r.path.startsWith(BASE + "api/slots/") && r.ifNoneMatch === "*")

export const dot = (box, name) => box.getByRole("img", { name })
export const nav = (page) => page.getByRole("navigation", { name: "Main" })
/** The shell's banner while the gateway is unreachable, its words, and its Reconnect. */
export const unreachable = (page) => page.locator("[data-slot=connection-banner]")
export const unreachableSince = async (page) => (await unreachable(page).getByText(/^Gateway unreachable since /).innerText()).trim()
export const reconnectOf = (page) => unreachable(page).getByRole("button", { name: "Reconnect", exact: true })
export const saveBar = (page) => page.getByRole("group", { name: "Unsaved changes" })
export const saveButton = (page) => saveBar(page).getByRole("button", { name: "Save", exact: true })
export const discardOf = (page) => saveBar(page).getByRole("button", { name: "Discard", exact: true })

export async function addMenu(page, item) {
  await nav(page).getByRole("button", { name: "Add", exact: true }).click()
  await page.getByRole("menuitem", { name: item, exact: true }).click()
}

/** Opens a new group's draft from Add, its name field open, and waits for its servers. */
export async function draftGroup(page) {
  await addMenu(page, "Group")
  await page.getByLabel(/^Name of New group/).waitFor()
  await page.locator("tbody tr").first().waitFor()
}

/** A stored group's address, never the draft's. */
export const STORED_GROUP = /\/groups\/(?!new$)[^/]+$/

/** Opens a column's filters from its header, or where a narrow screen hides the column, from the chip line's Filter button at its tab. */
export async function openFilter(page, column) {
  const header = page.locator("thead").getByRole("button", { name: `Filter servers by ${column}`, exact: true })
  if (await header.isVisible()) await header.click()
  else {
    await page.getByRole("button", { name: "Filter", exact: true }).click()
    await page.getByRole("dialog").getByRole("tab", { name: column, exact: true }).click()
  }
  return page.getByRole("dialog")
}

/** A server's row, by the name it shows. A row's words also name the list's most stable server, so its text alone can't find it. */
export const rowOf = (page, name) => page.locator("tbody tr").filter({ has: page.getByRole("button", { name, exact: true }) })

/** The class a group's tab dims a server it doesn't hold by. */
export const OUTSIDE = "text-muted-foreground"

/** Whether a row is dimmed, as a group's tab dims a server it doesn't hold: its last cell is. */
export const dimmed = async (page, name) => (await rowOf(page, name).locator("td").last().getAttribute("class")).includes(OUTSIDE)

/** Shows the servers a stored group's tab keeps out of sight, the ones outside the group. */
export const showOthers = (page) => page.getByRole("button", { name: /^Show \d+ other servers?$/ }).click()

/** A server's box on a group's tab, and whether it is ticked. */
export const boxOf = (page, name) => page.getByRole("checkbox", { name: `Select ${name}`, exact: true })

export const tickedOf = async (page, name) => (await boxOf(page, name).getAttribute("aria-checked")) === "true"
export const textChip = (page, label) => page.getByRole("textbox", { name: label, exact: true })

/** What a group's table shows: its count, its chips as the eye reads them, a box as ☑ or ☐, and each row as `+:name`, with `-` for
 * a row its rule leaves out, dimmed. */
export const tableNow = () => {
  const count = /\b\d+ (?:of \d+ )?servers?\b/.exec(document.querySelector("main")?.innerText ?? "")?.[0] ?? null
  const seen = (chip) => {
    const copy = chip.cloneNode(true)
    copy.querySelectorAll(".sr-only").forEach((e) => e.remove())
    copy.querySelectorAll("[data-facet=box] > [aria-hidden]").forEach((mark) => mark.replaceWith(mark.querySelector("svg") ? "☑ " : "☐ "))
    return copy.textContent.replace(/\s+/g, " ").trim()
  }
  const chips = [...document.querySelectorAll('[aria-label="Filters"] > [aria-label$=" filter"]')].map(seen)
  const at = [...document.querySelectorAll("thead th")].findIndex((th) => th.innerText.trim().startsWith("Name"))
  const rows = [...document.querySelectorAll("tbody tr")].map((tr) => `${tr.cells[at].className.includes("text-muted-foreground") ? "-" : "+"}:${tr.cells[at].innerText.trim()}`)
  return JSON.stringify({ count, chips, rows })
}

export const tableOf = async (page) => JSON.parse(await page.evaluate(tableNow))

/** Waits until every read of `path` the daemon has had is answered, and the page has had a moment to show it. */
export async function readsAnswered(page, path) {
  await until(() => requests("GET", path).every((r) => r.status !== 0), `the reads of ${path}`)
  await page.waitForTimeout(300)
}

/** Aurora with one server failing now. */
export const auroraWithDown = (id) => [server("l-ams", "Amsterdam", "NL", 15), server("l-fra", "Frankfurt", "DE", 9), server("l-par", "Paris", "FR", 19)]
  .map((s) => (s.id === id ? { ...s, health: { ...s.health, verdict: "failed" } } : s))

/** Writes to `url` kept at the daemon's door until `release`, which lets every one waiting there through. */
export function holdWrites(page, url) {
  const waiting = []
  return {
    install: () => page.route(url, async (r) => {
      if (r.request().method() === "GET") return r.continue()
      await new Promise((done) => { waiting.push(done) })
      await r.continue()
    }),
    release: async () => {
      await until(() => waiting.length > 0, "a write at the daemon's door")
      while (waiting.length > 0) waiting.shift()()
    },
  }
}

/** The reviewer's ordering for a Delete refused as referenced: another writer points EU at the doomed thing, the daemon refuses
 * at the newer revision, and the read that follows lands with the older view, as one begun before the refusal can. */
export async function deleteRefusedOverAnOldRead(path, name, exit) {
  daemon.changeSlot("eu", { exit: { kind: "direct" } })
  const { page, close } = await open(path)
  try {
    await page.getByRole("button", { name: `Delete ${name}` }).click()
    const dialog = page.getByRole("alertdialog")
    const remove = dialog.getByRole("button", { name: "Delete", exact: true })
    await until(() => remove.isEnabled(), "Delete enables")
    const old = await fetch(daemon.url + "api/state").then((r) => r.json())
    daemon.changeSlot("eu", { exit }, { announce: false })
    let reads = 0
    await page.route("**/api/state", (r) => (++reads === 1 ? r.fulfill({ json: old }) : r.continue()))
    await remove.click()
    await until(() => daemon.log().some((r) => r.method === "DELETE" && r.status === 409), "the daemon refuses the delete")
    const usedBy = dialog.getByRole("region", { name: "Used by" })
    await until(() => reads >= 1, "the read after the refusal")
    await usedBy.locator("[data-slot=skeleton]").first().waitFor()
    assert.equal(await remove.getAttribute("aria-busy"), "true", "the old view lands and Delete is Pending while the blockers are read")
    assert.equal(await dialog.getByRole("button", { name: "Cancel" }).isEnabled(), true, "the delete was answered, so Cancel closes the dialog")
    await usedBy.getByRole("combobox", { name: "Exit of EU" }).waitFor({ timeout: 5_000 })
    assert.ok(reads >= 2, "the store reads the view again past the refusal")
    assert.equal(await usedBy.locator("[data-slot=skeleton]").count(), 0, "read, the blocker is EU's row")
    assert.equal(await remove.isDisabled(), true, "EU holds Delete back")
    assert.equal(await remove.getAttribute("aria-busy"), null, "and Delete is no longer Pending")
    assert.equal(await toast(page, "").count(), 0, "the refusal stands in the dialog alone")
  } finally {
    await close()
  }
}

/** Another writer renames the item at `path` while its Delete asks, which the page hasn't read: Delete is refused as out of date,
 * the ask stays over what is stored now, and a second press deletes that. */
export async function staleDeleteAsksAgain(path, name, rename, stored) {
  daemon.changeSlot("eu", { exit: { kind: "direct" } })
  const { page, close } = await open(path)
  try {
    await page.getByRole("button", { name: `Delete ${name}` }).click()
    const dialog = page.getByRole("alertdialog")
    const remove = dialog.getByRole("button", { name: "Delete", exact: true })
    await until(() => remove.isEnabled(), "Delete enables")
    const release = daemon.holdReads("api/state")
    rename("Theirs")
    await remove.click()
    await until(() => requests("DELETE", `api/${path}`).some((r) => r.status === 412), "the daemon refuses a delete of what the page never showed")
    release()
    await toast(page, "changed elsewhere").waitFor()
    await dialog.getByRole("heading", { name: "Delete Theirs?" }).waitFor()
    assert.ok(stored(), "nothing was deleted unseen")
    await remove.click()
    await until(() => !stored(), "the second press deletes what the ask now names")
  } finally {
    await close()
  }
}

/** A source in each state its heading draws, troubledSources', with the list's group of 8 failovers. */
export function seedTroubled(at = Date.now()) {
  const t = troubledSources(at)
  const rule = { sources: { not: false, values: ["soon"] }, countries: { not: false, values: [] }, protocols: { not: false, values: [] }, include: "", exclude: "", box: null }
  daemon.set({
    catalogue: t.servers, sources: new Map(t.sources.map((x) => [x.id, x])), refreshes: t.refreshes, analytics: t.analytics, slots: new Map(),
    groups: new Map([["shaky", { ...groupView("shaky", 1, { name: "Shaky", members: rule }, [], t.servers), moves7d: 8 }]]),
  })
  return t
}

export const headingOf = (page) => page.locator("[data-slot=source-heading]")

/** Named parts as the lines they stand on, top to bottom, each line's in order: ["Search · Filter", "Save"]. */
export async function linesOf(parts) {
  const boxes = await Promise.all(Object.entries(parts).map(async ([name, part]) => ({ name, ...await part.boundingBox() })))
  const lines = []
  for (const box of boxes.toSorted((a, b) => a.y - b.y)) {
    const middle = box.y + box.height / 2
    const line = lines.find(([first]) => middle > first.y && middle < first.y + first.height)
    if (line) line.push(box)
    else lines.push([box])
  }
  return lines.map((line) => line.toSorted((a, b) => a.x - b.x).map((box) => box.name).join(" · "))
}

/** The words an element shows, in order: no screen reader's words, nothing hidden at this width. */
export const shownWords = (locator) => locator.evaluate((el) => {
  /* An inline run's dot is drawn before its item, and shown where the run's sideways clip leaves it: between two items on a line. */
  const dotShown = (item) => getComputedStyle(item, "::before").content !== "none"
    && item.getBoundingClientRect().left + 8 > item.closest("[data-inline-links]").getBoundingClientRect().left
  const words = []
  const dotted = new Set()
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const host = n.parentElement
    if (!n.textContent.trim() || host.closest(".sr-only") || !host.checkVisibility()) continue
    const item = host.closest("[data-inline-item]")
    if (item && !dotted.has(item)) {
      dotted.add(item)
      if (dotShown(item)) words.push("·")
    }
    words.push(n.textContent.trim())
  }
  return words.join(" ").replace(/\s+/g, " ")
})

/** Whether an element's text is in the warning or destructive token, muted, or plain. */
export const toneOf = (locator) => locator.evaluate((el) => {
  const token = (name) => { const probe = document.createElement("span"); probe.style.color = `var(${name})`; document.body.append(probe); const c = getComputedStyle(probe).color; probe.remove(); return c }
  const colour = getComputedStyle(el).color
  return colour === token("--warning") ? "warn" : colour === token("--destructive") ? "bad" : colour === token("--muted-foreground") ? "muted" : "plain"
})

/** The card a fact, a button or a dot opens. */
export const card = (page) => page.locator("[data-radix-popper-content-wrapper]").last()

/** The words of the card a press on `control`, or a finger's tap, opens. Esc puts it away again. */
export async function cardWords(control, touch = false) {
  const page = control.page()
  await (touch ? control.tap() : control.click())
  await until(async () => (await page.locator("[data-radix-popper-content-wrapper]").count()) === 1, "the control's card")
  const words = await card(page).innerText()
  await page.keyboard.press("Escape")
  await until(async () => (await page.locator("[data-radix-popper-content-wrapper]").count()) === 0, "the card goes with Esc")
  return words
}

/** A source's week, whose name is its sentence: a button. */
export const weekButton = (page) => headingOf(page).getByLabel(/^7d(?: [^:]+)?: (No failovers|\d+ failovers?) (today|in the last)/)

/** A chart's readout in `scope` as it reads: its window, then each key's words that are seen. */
export const readoutOf = async (scope) => (await scope.locator("[data-slot=chart-readout]").innerText()).replace(/\s+/g, " ").trim()

/** Rests the pointer on the week card's line, at its `failover`th dashed line or at `x` px of its 288, and gives what the readout
 * then reads. */
export async function weekPlace(page, at) {
  const line = card(page).locator("[data-slot=chart] svg").first()
  await line.waitFor()
  const box = await line.boundingBox()
  const x = typeof at === "number" ? at : Number(await card(page).locator("[data-slot=week-failover]").nth(at.failover).getAttribute("x1"))
  await page.mouse.move(box.x + (x * box.width) / 288, box.y + 6)
  await until(async () => (await card(page).locator("[data-slot=chart-window]").innerText()) !== "7d", "the readout reads the place")
  await page.waitForTimeout(50)
  return readoutOf(card(page))
}

/** Each row a card or a popover in `scope` draws: its name's right edge and its value's left, and the row's words. */
export const rowsOf = (scope) => scope.evaluate((el) => [...el.querySelectorAll("[data-slot=row]")]
  .map((row) => { const [name, value] = row.children; return { words: `${name.textContent} ${value.textContent}`.trim(), name: name.getBoundingClientRect().right, value: value.getBoundingClientRect().left, nameLeft: name.getBoundingClientRect().left } }))

/** Refresh, whose name is what a screen reader hears. */
export const refreshButton = (page) => headingOf(page).getByRole("button", { name: /^Refresh/ })

/** Opens `path` with every GET of `held` held until the returned `release`, which answers them from the daemon. */
export async function openHolding(path, held, { width = 1440 } = {}) {
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: "dark", locale: "en-US" })
  const page = await context.newPage()
  page.setDefaultTimeout(10_000)
  const waiting = []
  let releasing = false
  await page.route((url) => url.pathname.startsWith(BASE + held), (route) => {
    if (route.request().method() !== "GET" || releasing) return route.fallback()
    waiting.push(route)
  })
  await page.goto(daemon.url + path)
  const release = async () => {
    releasing = true
    for (const route of waiting.splice(0)) await route.fallback()
  }
  return { page, release, close: () => context.close() }
}

/** Aurora over `n` servers, worst ping last, their names two words so a search can name one. */
export const manyServers = (n) => daemon.set({ catalogue: Array.from({ length: n }, (_, i) => server(`l-${i + 1}`, `Node ${i + 1}x`, "NL", 10 + i)) })

export const among = (values) => ({ not: false, values })
export const rule = (sources, countries = [], box = null) => ({ sources: among(sources), countries: among(countries), protocols: among([]), include: "", exclude: "", box })

/** Groups of each kind: over a source, over a country, and by hand. */
export const seedGroups = () => daemon.set({
  groups: new Map([
    ["all-aurora", groupView("all-aurora", 1, { name: "All Aurora", members: rule(["aurora"]) }, ["eu"])],
    ["germany", groupView("germany", 2, { name: "Germany", members: rule([], ["DE"]) })],
    ["mine", groupView("mine", 1, { name: "Mine", members: rule([], [], "ticked"), ticked: ["l-ams", "l-fra"] }, ["eu"])],
  ]),
})
