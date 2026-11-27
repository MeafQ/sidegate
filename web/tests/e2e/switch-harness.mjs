// What the checks of switching a group or a source share: its slots, its menu, and its presses.
import { slotView } from "./fake-daemon.mjs"
import { daemon, requests, tile, toast, until } from "./page-harness.mjs"

export const AURORA = "all-aurora"

/** EU and Home on the group All Aurora, both on Amsterdam, second in its order; Lab on the source Aurora, on Frankfurt; Office on
 * Paris itself and Kids on Direct. */
export function owners({ order = ["l-fra", "l-ams", "l-par"] } = {}) {
  const at = (id, name, exit, minute, server) => ({ ...slotView(id, 3, { name, exit }), createdAt: new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString(), server, appliedServer: server, runtime: { ...slotView(id, 3, { name, exit }).runtime, applied: server ? { kind: "up", server } : { kind: "direct" } } })
  const group = { kind: "group", group: AURORA }
  const slots = [
    at("eu", "EU", group, 1, "l-ams"), at("home", "Home", group, 2, "l-ams"), at("lab", "Lab", { kind: "source", source: "aurora" }, 3, "l-fra"),
    at("office", "Office", { kind: "server", server: "l-par" }, 4, "l-par"), { ...at("kids", "Kids", { kind: "direct" }, 5, null), status: "direct" },
  ]
  const aurora = daemon.groups()[0]
  daemon.set({ slots: new Map(slots.map((x) => [x.id, x])), groups: new Map([[AURORA, { ...aurora, order, firstChoice: order[0], usedBy: ["eu", "home"] }]]) })
}

/** The pin at the end of a box's server line: the line's one control, which opens its owner's servers. */
export const line = (page, slot) => tile(page, slot).locator("[data-slot=switch-pin]")
/** What a box's server line says beside its pin, named by its title, "Server of All Aurora: Amsterdam". */
export const says = (page, slot) => tile(page, slot).locator("[data-slot=switch-line]")
/** A box Switching to `server`, from a press of its owner's until its slot lands. */
export const switching = (page, slot, server) => tile(page, slot).getByRole("status", { name: `Switching to ${server}`, exact: true })
export const menu = (page) => page.locator("[data-radix-popper-content-wrapper]").filter({ has: page.locator("[cmdk-list]") })
export const row = (page, server) => menu(page).getByRole("option").filter({ hasText: server })
/** The band atop the open menu, while a pin holds or no server carries the routes: on a pin, its Set to for a length other than
 * the pin's own, and Return to auto. On Auto with a server carrying them there is none. */
export const band = (page) => menu(page).locator("[data-slot=switch-band]")
/** The row the routes are on, on Auto: marked in place, its press pins it there. */
export const inUse = (page) => menu(page).locator("[cmdk-item][data-current=true]")
export const setTo = (page, hold) => band(page).getByRole("button", { name: `Set to ${hold}`, exact: true })
/** The footer's Pin for, 1h, 4h or 24h, and the one it has chosen. */
export const pinFor = (page) => menu(page).getByRole("radiogroup", { name: "Pin for", exact: true })
export const holdOf = (page, hold) => pinFor(page).getByRole("radio", { name: hold, exact: true })
export const chosenHold = async (page) => (await pinFor(page).locator("[data-state=on]").innerText()).trim()
/** How long each press of `server` asked to hold it, in seconds. */
export const pressedFor = (server) => presses(server).map((r) => JSON.parse(r.body).seconds)

/** Picks `server` in the open menu as a reader does: one press of its row pins it, for the length Pin for has chosen. */
export const pick = (page, server) => row(page, server).click()

/** Picks the server `typed` finds by keys: Enter on its row pins it. */
export async function pickByKeys(page, typed) {
  await page.keyboard.type(typed)
  await page.keyboard.press("Enter")
}
export const presses = (server) => requests("POST", `api/groups/${AURORA}/preferred/${server}`)

/** Holds the next press until the returned release lets it through. */
export async function hold(page) {
  let release
  const released = new Promise((r) => { release = r })
  await page.route((url) => url.pathname.includes("/preferred/"), async (route) => { await released; await route.continue().catch(() => {}) }, { times: 1 })
  return () => release()
}

export const busy = async (locator) => (await locator.getAttribute("aria-disabled")) === "true"

export const anyPress = () => daemon.log().filter((r) => r.method === "POST" && r.path.includes("/preferred/"))

/** The toast that says `server`'s check `words`, "failed" or "not run", over its muted `reason`, and not one that is leaving, which a
 * press of the same server puts beside the new one for a moment. */
export const failedToast = (page, server, words = "failed", reason = "No response") => toast(page, server).and(page.locator(":not([data-removed=true])")).filter({ hasText: words }).getByText(reason, { exact: true })

/** Two frames, so an answer that came has been drawn and met. */
export const painted = (page) => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))

/** Until the owner's write is answered and read, so no box of it waits. */
export const settled = (page) => until(async () => !(await busy(line(page, "EU"))) && !(await busy(line(page, "Home"))) && (await line(page, "EU").getAttribute("aria-busy")) === null, "the owner's write settled")
