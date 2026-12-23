import { fading, opened } from "./page-harness.mjs"

/** A Network connection's row of `bridge`, its checkbox and the button that unfolds it. */
export const networkRow = (dialog, bridge) => dialog.locator(`[data-slot=network-row][data-bridge="${bridge}"]`)
export const tick = (dialog, bridge) => networkRow(dialog, bridge).getByRole("checkbox")
export const folder = (dialog, bridge) => networkRow(dialog, bridge).locator("[data-slot=network-fold]")
/** A listener's box of allowed clients, or an unfolded network's (the first one's with no `bridge`): its + button, or all of it while empty. */
export const allowBox = (dialog, bridge) => (bridge ? networkRow(dialog, bridge) : dialog).locator("[data-part=matches]").first()
export const chips = (dialog) => dialog.locator(":is([data-slot=allow-box], [data-slot=network-box], [data-slot=scope-rest]) [data-chip]")
/** The open list's row for all clients of its network, the current one while it has them. */
export const wholeNetwork = (page) => opened(page).getByRole("option", { name: /^(All clients|Все клиенты)/ })
/** A Network connection's chips, each after its network's name, and those under the list by themselves; for a ticked network with
 * none, what its empty box says it takes. Every network it takes is unfolded to read them, over an open picker too. */
export const shares = (dialog) => dialog.locator("[data-slot=network-list]").evaluate(async (list) => {
  const words = (el) => el.innerText.replace(/\s+/g, " ").trim()
  for (const fold of list.querySelectorAll("[data-slot=network-row]:has([role=checkbox][aria-checked=true]) [data-slot=network-fold][aria-expanded=false]")) fold.click()
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  const said = (row) => {
    const chips = [...row.querySelectorAll("[data-chip]")].map(words)
    return chips.length > 0 || !row.querySelector("[role=checkbox][aria-checked=true]") ? chips : [words(row.querySelector("[data-part=matches] > span")).split(" — ")[0]]
  }
  return [
    ...[...list.querySelectorAll("[data-slot=network-row]")].flatMap((row) => said(row).map((what) => `${row.getAttribute("aria-label")} ${what}`)),
    ...[...list.parentElement.querySelectorAll("[data-slot=scope-rest] [data-chip]")].map(words),
  ]
})

/** Unfolds these networks' rows. */
export async function unfold(dialog, ...bridges) {
  for (const bridge of bridges) if ((await folder(dialog, bridge).getAttribute("aria-expanded")) === "false") await folder(dialog, bridge).click()
}

export async function pasteAllow(page, text) {
  await opened(page).locator("[cmdk-input]").evaluate((input, value) => {
    const data = new DataTransfer()
    data.setData("text", value)
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }))
  }, text)
}

/** Closes the open popover and waits until it has faded. */
export async function closePicker(page) {
  await page.keyboard.press("Escape")
  await fading(page).waitFor({ state: "detached" })
}

/** Types or pastes `text` into the box, `bridge`'s where the gateway has several networks. */
export async function addAllow(page, dialog, text, bridge) {
  if (bridge) await unfold(dialog, bridge)
  await allowBox(dialog, bridge).click()
  const input = opened(page).locator("[cmdk-input]")
  if (text.includes("\n")) await pasteAllow(page, text)
  else {
    await input.fill(text)
    await input.press("Enter")
  }
  await closePicker(page)
}

/** Ticks these networks: each whole, or all that is left of it. */
export async function chooseMore(dialog, ...bridges) {
  for (const bridge of bridges) await tick(dialog, bridge).click()
}

/** Leaves a Network connection's dialog on these networks alone, each of them whole. */
export async function chooseWhole(dialog, ...bridges) {
  const taken = dialog.locator("[data-slot=network-row] [role=checkbox][aria-checked=true], [data-slot=scope-rest] [data-part=remove-match]")
  for (let left = await taken.count(); left > 0; left = await taken.count()) await taken.first().click()
  await chooseMore(dialog, ...bridges)
}
